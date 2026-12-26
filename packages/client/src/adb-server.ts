import { AdbForwards } from "./adb-forward.js";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { adbAccepted, type AdbTarget, type Attached } from "../../../shared/wire.js";

// Never deserialize a local route from the remote control channel.
export interface NativeTarget extends AdbTarget {
    port: number;
    transportId: number;
    signal: AbortSignal;
}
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
    private native = new Map<string, NativeTarget>();
    private next = 1;
    private readonly listener = createServer(socket => this.accept(socket));
    private readonly forwards = new AdbForwards((socket, target, service) => {
        socket.on("error", () => socket.destroy());
        socket.setTimeout(15000, () => socket.destroy());
        this.connect(socket, target, stream => {
            // Don't expose the service status or send any application bytes until
            // the Server has switched out of ADB request parsing.
            stream.write(frame(service));
            stream.on("readable", function status() {
                const ack: Buffer | null = stream.read(4);
                if (!ack) return;
                stream.off("readable", status);
                if (socket.destroyed || ack.toString("latin1") !== "OKAY") return stream.destroy();
                socket.setTimeout(0);
                stream.pipe(socket);
                socket.pipe(stream);
            });
        });
    });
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
    sync(devices: Attached[], targets: AdbTarget[] | undefined, local: NativeTarget[] = []) {
        validate(devices, targets);
        // A transport ID is local to one daemon generation. Only export the
        // mounts observed by our own guardian; never union two daemon lists.
        const all = [...targets, ...local];
        if (
            new Set(all.map(t => t.serial)).size !== all.length ||
            new Set(all.map(t => t.id)).size !== all.length
        )
            throw Error("Ambiguous mixed ADB targets");
        this.native = new Map(local.map(t => [t.channel, t]));
        this.devices = all.map(t => {
            const old = this.devices.find(d => d.channel === t.channel);
            if (old && (old.serial !== t.serial || old.id !== t.id))
                throw Error("Reused ADB channel");
            return { ...t, transport: old?.transport ?? this.next++ };
        });
        this.forwards.sync(this.devices);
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
        this.readRequest(socket, 1024, data => this.request(socket, data.toString("latin1")));
    }
    private readRequest(
        socket: Socket,
        limit: number,
        receive: (data: Buffer, header: Buffer) => void,
    ) {
        let header: Buffer | null = null;
        let length = 0;
        const read = () => {
            if (!header) {
                header = socket.read(4);
                if (!header) return;
                const text = header.toString("latin1");
                if (!/^[a-f\d]{4}$/i.test(text)) return socket.destroy();
                length = parseInt(text, 16);
                if (!length || length > limit) return socket.destroy();
            }
            const data: Buffer | null = socket.read(length);
            if (!data) return;
            socket.off("readable", read);
            if (data.length !== length) return socket.destroy();
            receive(data, header);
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
    private request(socket: Socket, request: string, pinned?: Target) {
        const reply = (value: string) => socket.end("OKAY" + frame(value));
        if (
            pinned &&
            !/^host:(?:list-forward$|forward:|killforward:|killforward-all$)/.test(request)
        )
            return fail(socket, "unsupported request after transport selection");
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
            /^(host|host-usb|host-local|host-serial:[\w.-]+|host-transport-id:\d+):(list-forward|forward:.*|killforward:.*|killforward-all|features|get-state|get-devpath|get-serialno|wait-for-(any|usb|local)-(device|disconnect))$/.exec(
                request,
            );
        if (query) {
            const [, scope, operation, mode, wait] = query;
            if (!pinned && scope === "host" && operation === "list-forward")
                return reply(this.forwards.list());
            const matches = () =>
                this.devices.filter(d => {
                    if (pinned && pinned.channel !== d.channel) return false;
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
            if (operation === "list-forward") return reply(this.forwards.list(device.channel));
            if (operation.startsWith("forward:") || operation.startsWith("killforward")) {
                socket.write("OKAY");
                return this.forwards.change(device, operation).then(
                    port => socket.end("OKAY" + (port ? frame(port) : "")).destroySoon(),
                    error => fail(socket, error.message),
                );
            }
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
                    : "device not found or unsupported Staff ADB host request",
            );
        const [target] = selected;
        this.selected.set(socket, target.channel);
        this.connect(socket, target, (stream, detach) => {
            socket.write(adbAccepted);
            if (request.startsWith("host:tport:")) {
                const id = Buffer.alloc(8);
                id.writeBigUInt64LE(BigInt(target.transport));
                socket.write(id);
            }
            // Recent adb clients select a transport before issuing host:forward.
            // Keep the selection pinned; never send a host request upstream.
            this.readRequest(socket, 0xffff, (data, header) => {
                if (data.subarray(0, 5).toString("latin1") === "host:") {
                    detach();
                    if (data.length > 1024 || socket.readableLength)
                        return fail(socket, "invalid host request");
                    return this.request(socket, data.toString("latin1"), target);
                }
                // A second host selection is never a device service, including
                // on a private daemon. Do not expose another transport this way.
                if (data.subarray(0, 5).toString("latin1") === "host-") {
                    detach();
                    return fail(socket, "unsupported host request");
                }
                socket.setTimeout(0);
                stream.write(Buffer.concat([header, data]));
                stream.pipe(socket);
                socket.pipe(stream);
            });
        });
    }
    private connect(
        socket: Socket,
        target: AdbTarget,
        ready: (stream: Socket, detach: () => void) => void,
    ) {
        const closed = () => socket.destroySoon();
        const local = this.native.get(target.channel);
        if (!this.devices.some(d => d.channel === target.channel) || local?.signal.aborted)
            return socket.destroy();
        const handshake = (stream: Socket) => {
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
                ready(stream, () => {
                    stream.off("close", closed);
                    stream.destroy();
                });
            };
            stream.on("readable", accepted);
        };
        let upstream: Socket;
        if (local) {
            upstream = createConnection({
                host: "127.0.0.1",
                port: local.port,
                signal: local.signal,
            });
            upstream.on("error", () => upstream.destroy());
            upstream.write(frame(`host:transport-id:${local.transportId}`));
            handshake(upstream);
        } else upstream = this.open(target.channel, handshake);
        socket.once("close", () => upstream.destroy());
        upstream.once("close", closed);
    }
}
