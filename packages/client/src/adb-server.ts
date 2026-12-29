import pkg from "../package.json" with { type: "json" };
import { AdbForwards } from "./adb-forward.js";
import { devicesProto } from "./adb-track.js";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import {
    adbAccepted,
    moreTargets,
    noTarget,
    qualifier,
    matchesPick,
    type AdbOffline,
    type AdbTarget,
    type Attached,
    validOfflineDetails,
} from "../../../shared/wire.js";

// Never deserialize a local route from the remote control channel.
export interface NativeTarget extends AdbTarget {
    port: number;
    transportId: number;
    signal: AbortSignal;
}
interface Target extends AdbTarget {
    transport: number;
    state: "device";
}
type Row = Target | (AdbOffline & { remote: false; transport: number; state: "offline" });
const requestTimeout = 10000;
// Pending host streams must not take all 128 local connections. Keep room for
// the other subscription kind, short queries and selected device services.
const subscriptionLimits = { wait: 64, tracker: 32 };
// SDK transports also depend on a live disconnect wait. Don't let waits for
// absent devices consume every slot before the SDK gets to subscribe.
const arrivalLimit = subscriptionLimits.wait - 8;
type Subscription = { kind: "tracker" | "arrival" | "departure"; notify: () => void };

function hostScope(scope: string) {
    if (scope === "host") return "any";
    if (scope === "host-usb") return "usb";
    if (scope === "host-local") return "local";
}
function prefix(length: number) {
    return length.toString(16).padStart(4, "0");
}
function frame(value: string) {
    return prefix(Buffer.byteLength(value)) + value;
}
function fail(socket: Socket, reason: string) {
    socket.end("FAIL" + frame(reason)).destroySoon();
}
// Minimal local AdbServerStatus strings. Do not pretend the gateway is a stock
// SDK or expose any paths, upstream information or unobserved USB/MDNS settings.
function gatewayStatus() {
    function text(id: number, value: string) {
        const body = Buffer.from(value);
        if (body.length > 127) throw Error("Invalid gateway build metadata");
        return Buffer.concat([Buffer.from([id * 8 + 2, body.length]), body]);
    }
    return Buffer.concat([
        text(5, `Staff Device Bridge ${pkg.version}`),
        text(6, "Staff Device Bridge gateway"),
        text(9, process.platform),
    ]);
}
const status = gatewayStatus();
// AOSP list_transports sorts a copy. The serial alphabet is ASCII, not locale text.
function displayOrder(a: Row, b: Row) {
    if (a.remote !== b.remote) return a.remote ? 1 : -1;
    return a.serial < b.serial ? -1 : a.serial > b.serial ? 1 : 0;
}
function rows(devices: Row[], long: boolean) {
    return devices
        .toSorted(displayOrder)
        .map(d => {
            if (!long) return `${d.serial}\t${d.state}\n`;
            const details = d.details ? ` ${d.details}` : "";
            return `${d.serial.padEnd(22)} ${d.state}${details} transport_id:${d.transport}\n`;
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
    // Select over visible rows first. Only devices can own streams or forwards.
    private visible: Row[] = [];
    private devices: Target[] = [];
    private native = new Map<string, NativeTarget>();
    private next = 1;
    private readonly listener = createServer(socket => this.accept(socket));
    private readonly forwards = new AdbForwards((socket, target, service) => {
        socket.on("error", () => socket.destroy());
        socket.setTimeout(15000, () => socket.destroy());
        this.connect(socket, [target], stream => {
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
    private readonly reading = new Set<Socket>();
    private readonly subscriptions = new Map<Socket, Subscription>();

    constructor(
        private readonly open: (channel: string, ready: (socket: Socket) => void) => Socket,
        private readonly checkSelection: boolean,
    ) {}

    async listen(port: number) {
        this.listener.maxConnections = 128;
        this.listener.listen(port, "127.0.0.1");
        await once(this.listener, "listening");
    }
    close() {
        this.listener.close();
        this.sync([], []);
        // listener.close() does not cancel partially received host requests.
        for (const socket of this.reading) socket.destroy();
        this.reading.clear();
        for (const socket of this.subscriptions.keys()) socket.destroy();
        this.subscriptions.clear();
    }
    target(id: string) {
        return this.devices.find(d => d.id === id);
    }
    private allocate() {
        if (!Number.isSafeInteger(this.next)) throw Error("ADB transport IDs exhausted");
        return this.next++;
    }
    sync(
        devices: Attached[],
        targets: AdbTarget[] | undefined,
        local: NativeTarget[] = [],
        offline: AdbOffline[] = [],
    ) {
        validate(devices, targets);
        if (
            !Array.isArray(offline) ||
            offline.length > devices.length ||
            offline.some(
                r =>
                    !r ||
                    Object.keys(r).length !== 3 ||
                    !devices.some(
                        d =>
                            d.id === r.id &&
                            !d.online &&
                            !d.fastboot &&
                            (d.status === "offline" || d.status === "checking"),
                    ) ||
                    typeof r.serial !== "string" ||
                    !/^[\w.-]{1,128}$/.test(r.serial) ||
                    /^(unknown|0+|emulator-.*)$/i.test(r.serial) ||
                    !validOfflineDetails(r.details),
            )
        )
            throw Error("Invalid offline ADB rows");
        // A transport ID is local to one daemon generation. Only export the
        // mounts observed by our own guardian; never union two daemon lists.
        const routes = [...targets, ...local];
        const all = [...routes, ...offline];
        if (
            new Set(all.map(t => t.serial)).size !== all.length ||
            new Set(all.map(t => t.id)).size !== all.length
        )
            throw Error("Ambiguous mixed ADB targets");
        const active = routes.map((t): Target => {
            const old = this.devices.find(d => d.channel === t.channel);
            if (old && (old.serial !== t.serial || old.id !== t.id))
                throw Error("Reused ADB channel");
            return { ...t, state: "device", transport: old?.transport ?? this.allocate() };
        });
        // A display ID survives identical snapshots only; never promote it to a route.
        const hints = offline.map(({ id, serial, details }): Row => {
            const old = this.visible.find(
                d =>
                    d.state === "offline" &&
                    d.id === id &&
                    d.serial === serial &&
                    d.details === details,
            );
            const transport = old?.transport ?? this.allocate();
            return { id, serial, details, transport, remote: false, state: "offline" };
        });
        this.devices = active;
        this.visible = [...active, ...hints];
        this.native = new Map(local.map(t => [t.channel, t]));
        this.forwards.sync(this.devices);
        for (const [socket, channel] of this.selected) {
            if (!this.devices.some(d => d.channel === channel)) socket.destroy();
        }
        for (const [socket, { notify }] of this.subscriptions) {
            if (this.active(socket)) notify();
        }
    }
    private accept(socket: Socket) {
        this.reading.add(socket);
        socket.on("error", () => socket.destroy());
        socket.once("close", () => {
            this.reading.delete(socket);
            this.selected.delete(socket);
            this.subscriptions.delete(socket);
        });
        socket.setTimeout(requestTimeout, () => socket.destroy());
        this.readRequest(socket, 1024, data => {
            this.reading.delete(socket);
            if (!socket.destroyed) this.request(socket, data.toString("latin1"));
        });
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
    // Both sync and admission can run between destroy() and the close event.
    private active(socket: Socket) {
        if (!socket.destroyed && !socket.readableEnded && socket.writable) return true;
        this.subscriptions.delete(socket);
        socket.destroy();
        return false;
    }
    private subscribe(socket: Socket, kind: Subscription["kind"], notify: () => void) {
        let waits = 0;
        let arrivals = 0;
        let trackers = 0;
        for (const [other, sub] of this.subscriptions) {
            if (!this.active(other)) continue;
            if (sub.kind === "tracker") trackers++;
            else {
                waits++;
                if (sub.kind === "arrival") arrivals++;
            }
        }
        if (kind === "tracker") {
            if (trackers >= subscriptionLimits.tracker)
                return fail(socket, "too many ADB trackers");
        } else if (
            waits >= subscriptionLimits.wait ||
            (kind === "arrival" && arrivals >= arrivalLimit)
        ) {
            return fail(socket, "too many ADB waits");
        }
        // Input after a one-way host request (including EOF) cancels only that
        // subscription. Do not tear down a terminal reply already flushing.
        const cancel = () => {
            if (this.subscriptions.delete(socket)) socket.destroy();
        };
        this.subscriptions.set(socket, { kind, notify });
        socket.setTimeout(0);
        socket.once("data", cancel);
        socket.once("end", cancel);
        socket.write("OKAY");
        socket.resume();
        if (kind === "tracker") notify();
    }
    private request(socket: Socket, request: string, pinned?: Target) {
        const reply = (value: string) => socket.end("OKAY" + frame(value));
        if (
            pinned &&
            !/^host:(?:features$|get-(?:state|devpath|serialno)$|list-forward$|forward:|killforward:|killforward-all$)/.test(
                request,
            )
        )
            return fail(socket, "unsupported request after transport selection");
        if (request === "host:version") return reply("0029");
        // Advertise only the implemented gateway capability, never a device union.
        if (request === "host:host-features")
            return reply("devicetracker_proto_format,server_status");
        if (request === "host:server-status") {
            socket.end(Buffer.concat([Buffer.from("OKAY" + prefix(status.length)), status]));
            return;
        }
        if (request === "host:devices" || request === "host:devices-l")
            return reply(rows(this.visible, request.endsWith("-l")));
        const track = /^host:track-devices(?:-l|-proto-(binary|text))?$/.exec(request);
        if (track) {
            if (socket.readableLength) return socket.destroy();
            let previous: Buffer | undefined;
            return this.subscribe(socket, "tracker", () => {
                const body = track[1]
                    ? devicesProto(this.visible.toSorted(displayOrder), track[1] === "text")
                    : Buffer.from(rows(this.visible, request.endsWith("-l")));
                if (previous?.equals(body)) return;
                if (body.length > 0xffff || socket.writableNeedDrain) return socket.destroy();
                previous = body;
                socket.write(Buffer.concat([Buffer.from(prefix(body.length)), body]));
            });
        }
        const query =
            /^(host|host-usb|host-local|host-serial:(?:[\w.-]+|(\w+:[\w./-]{1,96}))|host-transport-id:\d+):(list-forward|forward:.*|killforward:.*|killforward-all|features|get-state|get-devpath|get-serialno|wait-for-(any|usb|local)-((?:device|any|disconnect)(?:-(?:device|any|disconnect))*))$/.exec(
                request,
            );
        if (query) {
            const [, scope, selector, operation, mode, wait] = query;
            // No new forwarding scopes. Reject invalid qualifiers even for an absent-device wait.
            if (selector && (!qualifier.test(selector) || operation.includes("forward")))
                return fail(socket, "unsupported host selector");
            if (!pinned && scope === "host" && operation === "list-forward")
                return reply(this.forwards.list());
            const matches = () =>
                this.visible.filter(d => {
                    if (
                        pinned &&
                        (d.state !== "device" ||
                            pinned.channel !== d.channel ||
                            pinned.transport !== d.transport)
                    )
                        return false;
                    if (selector) return matchesPick(d, selector);
                    // wait_service takes its type from the verb, not the outer host scope.
                    // Explicit serial/ID wins over type, including for disconnect.
                    if (
                        wait &&
                        (scope === "host" || scope === "host-local" || scope === "host-usb")
                    )
                        return mode === "any" || mode === (d.remote ? "local" : "usb");
                    return (
                        scope === "host" ||
                        scope === `host-serial:${d.serial}` ||
                        scope === `host-transport-id:${d.transport}` ||
                        scope === (d.remote ? "host-local" : "host-usb")
                    );
                });
            if (wait) {
                // A wait is not a selection. Keep waiting for an absent ID like stock,
                // without ever reusing a retired ID or granting a route.
                const states = wait.split("-");
                const gone = states.includes("disconnect");
                const present = states.includes("device") || states.includes("any");
                if (socket.readableLength) return socket.destroy();
                const readyCount = () => {
                    const found = matches();
                    // Ambiguity precedes the active-transport check, also for disconnect.
                    if (found.length > 1) return found.length;
                    const count = found[0]?.state === "device" ? 1 : 0;
                    if (count === 0 && !gone) return;
                    if (count === 1 && !present) return;
                    return count;
                };
                const finish = (count: number) => {
                    if (count > 1) return fail(socket, "more than one device/emulator");
                    socket.end("OKAY").destroySoon();
                };
                // An immediate result needs no subscription, even at capacity.
                const initial = readyCount();
                if (initial !== undefined) {
                    socket.write("OKAY");
                    return finish(initial);
                }
                return this.subscribe(socket, gone ? "departure" : "arrival", () => {
                    const count = readyCount();
                    if (count === undefined) return;
                    this.subscriptions.delete(socket);
                    socket.setTimeout(requestTimeout); // Bound only the final write, never the wait.
                    finish(count);
                });
            }
            // Direct host queries and forward changes can select a phone too. A
            // second request on an already selected socket must stay pinned.
            const pick =
                !pinned && this.checkSelection ? (selector ?? hostScope(scope)) : undefined;
            const targets = this.candidates(socket, matches(), pick);
            if (!targets) return;
            const answer = (device: Target) => {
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
                return reply(
                    device.details.split(" ").find(s => s.startsWith("usb:")) ?? "unknown",
                );
            };
            if (!pick) return answer(targets[0]);
            return this.connect(
                socket,
                targets,
                (_, detach, target) => {
                    detach();
                    answer(target);
                },
                pick,
            );
        }
        const serial = /^host:(?:transport|tport:serial):(.+)$/.exec(request)?.[1];
        const scope =
            serial && qualifier.test(serial)
                ? serial
                : /^host:(?:transport-|tport:)(any|usb|local)$/.exec(request)?.[1];
        const selected = this.visible.filter(d => {
            if (scope) return matchesPick(d, scope);
            if (serial) return serial === d.serial;
            return (
                request === `host:transport-id:${d.transport}` ||
                request === `host:tport:transport-id:${d.transport}`
            );
        });
        const pick = this.checkSelection ? scope : undefined;
        const targets = this.candidates(socket, selected, pick);
        if (!targets) return;
        this.connect(
            socket,
            targets,
            (stream, detach, target) => {
                this.selected.set(socket, target.channel);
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
            },
            pick,
        );
    }
    private candidates(socket: Socket, rows: Row[], pick?: string) {
        const active = rows.filter(row => row.state === "device");
        if (active.length && (pick || rows.length === 1)) return active;
        if (rows.length > 1) fail(socket, "more than one device/emulator");
        else fail(socket, rows.length ? "device offline" : "device not found");
    }
    private connect(
        socket: Socket,
        targets: AdbTarget[],
        ready: (stream: Socket, detach: () => void, target: Target) => void,
        pick?: string,
    ) {
        const closed = () => socket.destroySoon();
        const first = targets[0].channel;
        const local = this.native.get(first);
        if (local?.signal.aborted || !this.devices.some(d => d.channel === first))
            return socket.destroy();
        this.reading.add(socket);
        const handshake = (stream: Socket) => {
            if (socket.destroyed) return stream.destroy();
            const accepted = () => {
                const ack: Buffer | null = stream.read(pick ? 5 : 4);
                if (!ack) return;
                stream.off("readable", accepted);
                this.reading.delete(socket);
                const code = ack.toString("latin1", 0, 4);
                if (socket.destroyed || stream.readableLength) return stream.destroy();
                if (pick && (code === moreTargets || code === noTarget)) {
                    stream.off("close", closed);
                    stream.destroy();
                    return fail(
                        socket,
                        code === moreTargets ? "more than one device/emulator" : "device not found",
                    );
                }
                const channel = targets[pick ? ack[4] : 0]?.channel;
                const target = this.devices.find(d => d.channel === channel);
                if (code !== adbAccepted || !target) return stream.destroy();
                ready(
                    stream,
                    () => {
                        stream.off("close", closed);
                        stream.destroy();
                    },
                    target,
                );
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
        } else {
            const name = pick ? `${targets.map(t => t.channel).join(",")}:${pick}` : first;
            upstream = this.open(name, handshake);
        }
        socket.once("close", () => {
            this.reading.delete(socket);
            upstream.destroy();
        });
        upstream.once("close", closed);
    }
}
