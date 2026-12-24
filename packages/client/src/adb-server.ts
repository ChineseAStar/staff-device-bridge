import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { adbAccepted, type AdbTarget, type Attached } from "../../../shared/wire.js";

interface Target extends AdbTarget {
    transport: number;
}
function frame(value: string) {
    return Buffer.byteLength(value).toString(16).padStart(4, "0") + value;
}
function fail(socket: Socket, reason: string) {
    socket.end("FAIL" + frame(reason)).destroySoon();
}
function rows(devices: Target[], long: boolean) {
    return devices
        .map(d => {
            if (!long) return `${d.serial}\tdevice\n`;
            const details = d.details ? ` ${d.details}` : "";
            return `${d.serial.padEnd(22)} device${details} transport_id:${d.transport}\n`;
        })
        .join("");
}
function validate(
    devices: Attached[],
    targets: AdbTarget[] | undefined,
): asserts targets is AdbTarget[] {
    if (
        !Array.isArray(targets) ||
        targets.length !== devices.filter(d => d.online).length ||
        targets.some(
            t =>
                !t ||
                !devices.some(d => d.online && d.id === t.id) ||
                typeof t.serial !== "string" ||
                !/^[\w.-]{1,128}$/.test(t.serial) ||
                typeof t.channel !== "string" ||
                !/^adb:[a-f0-9]{32}$/.test(t.channel) ||
                typeof t.remote !== "boolean" ||
                typeof t.details !== "string" ||
                t.details.length > 440 ||
                (t.details !== "" &&
                    !t.details
                        .split(" ")
                        .every(s => /^(usb|product|model|device):[\w.:/-]{1,96}$/.test(s))) ||
                typeof t.features !== "string" ||
                !/^[\w,]{0,512}$/.test(t.features),
        ) ||
        new Set(targets.map(t => t.serial)).size !== targets.length ||
        new Set(targets.map(t => t.id)).size !== targets.length ||
        new Set(targets.map(t => t.channel)).size !== targets.length
    )
        throw Error("Invalid shared ADB targets");
}

// ADB host requests terminate here. Only a selected device service may cross the
// signed channel, and the Server independently enforces its current lease.
export class SharedAdb {
    private devices: Target[] = [];
    private next = 1;
    private readonly listener = createServer(socket => this.accept(socket));
    private readonly selected = new Map<Socket, string>();
    private readonly subscriptions = new Map<Socket, () => void>();

    constructor(
        private readonly open: (channel: string, ready: (socket: Socket) => void) => Socket,
    ) {}

    async listen(port: number) {
        this.listener.maxConnections = 128;
        this.listener.listen(port, "127.0.0.1");
        await once(this.listener, "listening");
    }
    close() {
        this.listener.close();
        this.sync([], []);
        for (const socket of this.subscriptions.keys()) socket.destroy();
    }
    target(id: string) {
        return this.devices.find(d => d.id === id);
    }
    sync(devices: Attached[], targets: AdbTarget[] | undefined) {
        validate(devices, targets);
        this.devices = targets.map(t => {
            const old = this.devices.find(d => d.channel === t.channel);
            if (old && (old.serial !== t.serial || old.id !== t.id))
                throw Error("Reused ADB channel");
            return { ...t, transport: old?.transport ?? this.next++ };
        });
        for (const [socket, channel] of this.selected) {
            if (!this.devices.some(d => d.channel === channel)) socket.destroy();
        }
        for (const notify of this.subscriptions.values()) notify();
    }
    private accept(socket: Socket) {
        socket.on("error", () => socket.destroy());
        socket.once("close", () => {
            this.selected.delete(socket);
            this.subscriptions.delete(socket);
        });
        socket.setTimeout(10000, () => socket.destroy());
        // Read exactly one host request. Following bytes belong to the device
        // service, and must not be decoded, re-encoded or sent as host commands.
        let length = 0;
        const read = () => {
            if (!length) {
                const header: Buffer | null = socket.read(4);
                if (!header) return;
                const text = header.toString("latin1");
                if (!/^[a-f\d]{4}$/i.test(text)) return socket.destroy();
                length = parseInt(text, 16);
                if (!length || length > 1024) return socket.destroy();
            }
            const data: Buffer | null = socket.read(length);
            if (!data) return;
            socket.off("readable", read);
            if (data.length !== length) return socket.destroy();
            this.request(socket, data.toString("latin1"));
        };
        socket.on("readable", read);
    }
    private subscribe(socket: Socket, notify: () => void) {
        socket.setTimeout(0);
        socket.once("data", () => socket.destroy());
        socket.resume();
        this.subscriptions.set(socket, notify);
        notify();
    }
    private request(socket: Socket, request: string) {
        const reply = (value: string) => socket.end("OKAY" + frame(value));
        if (request === "host:version") return reply("0029");
        if (request === "host:host-features") return reply("");
        if (request === "host:devices" || request === "host:devices-l")
            return reply(rows(this.devices, request.endsWith("-l")));
        if (request === "host:track-devices" || request === "host:track-devices-l") {
            socket.write("OKAY");
            let previous: string | undefined;
            return this.subscribe(socket, () => {
                const text = rows(this.devices, request.endsWith("-l"));
                if (previous === text) return;
                previous = text;
                if (socket.writableNeedDrain) return socket.destroy();
                socket.write(frame(text));
            });
        }
        const query =
            /^(host|host-usb|host-local|host-serial:[\w.-]+|host-transport-id:\d+):(features|get-state|get-devpath|get-serialno|wait-for-(any|usb|local)-(device|disconnect))$/.exec(
                request,
            );
        if (query) {
            const [, scope, operation, mode, wait] = query;
            const matches = () =>
                this.devices.filter(d => {
                    if ((mode === "usb" && d.remote) || (mode === "local" && !d.remote))
                        return false;
                    return (
                        scope === "host" ||
                        scope === `host-serial:${d.serial}` ||
                        scope === `host-transport-id:${d.transport}` ||
                        scope === (d.remote ? "host-local" : "host-usb")
                    );
                });
            if (wait) {
                // A transport number is never reassigned. Only a serial can reappear.
                if (
                    wait === "device" &&
                    scope.startsWith("host-transport-id:") &&
                    !matches().length
                )
                    return fail(socket, "transport not available");
                socket.write("OKAY");
                return this.subscribe(socket, () => {
                    const count = matches().length;
                    if ((wait === "disconnect") !== (count === 0)) return;
                    this.subscriptions.delete(socket);
                    if (count > 1) return fail(socket, "more than one device/emulator");
                    socket.end("OKAY");
                });
            }
            const candidates = matches();
            if (candidates.length !== 1)
                return fail(
                    socket,
                    candidates.length ? "more than one device/emulator" : "device not found",
                );
            const [device] = candidates;
            if (operation === "features") return reply(device.features);
            if (operation === "get-state") return reply("device");
            if (operation === "get-serialno") return reply(device.serial);
            return reply(device.details.split(" ").find(s => s.startsWith("usb:")) ?? "unknown");
        }
        const selected = this.devices.filter(d => {
            const mode = d.remote ? "local" : "usb";
            return (
                request === "host:transport-any" ||
                request === "host:tport:any" ||
                request === `host:transport-${mode}` ||
                request === `host:tport:${mode}` ||
                request === `host:transport:${d.serial}` ||
                request === `host:tport:serial:${d.serial}` ||
                request === `host:transport-id:${d.transport}` ||
                request === `host:tport:transport-id:${d.transport}`
            );
        });
        if (selected.length !== 1)
            return fail(
                socket,
                selected.length
                    ? "more than one device/emulator"
                    : "device not found or unsupported request",
            );
        const [target] = selected;
        this.selected.set(socket, target.channel);
        const upstream = this.open(target.channel, stream => {
            if (socket.destroyed) return stream.destroy();
            const accepted = () => {
                const ack: Buffer | null = stream.read(adbAccepted.length);
                if (!ack) return;
                stream.off("readable", accepted);
                if (
                    socket.destroyed ||
                    ack.toString("latin1") !== adbAccepted ||
                    stream.readableLength ||
                    !this.devices.some(d => d.channel === target.channel)
                )
                    return stream.destroy();
                socket.setTimeout(0);
                socket.write(ack);
                if (request.startsWith("host:tport:")) {
                    const id = Buffer.alloc(8);
                    id.writeBigUInt64LE(BigInt(target.transport));
                    socket.write(id);
                }
                stream.pipe(socket);
                socket.pipe(stream);
            };
            stream.on("readable", accepted);
        });
        socket.once("close", () => upstream.destroy());
        upstream.once("close", () => socket.destroySoon());
    }
}
