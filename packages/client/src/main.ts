#!/usr/bin/env node
import { validGroup } from "../../../shared/client.js";
import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { SharedAdb } from "./adb-server.js";
import { UsbWebClient } from "./usb-web.js";
import { UsbClient } from "./usb-client.js";
import { connectUsbHost, guardAdb, HostAdb, privateAdbPort, requestUsbHost } from "./usb-host.js";
import { receiverPath, receiveUsb } from "./usb-receiver.js";
import { sign } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import { parseArgs, promisify } from "node:util";
import { hostname } from "node:os";
import { once } from "node:events";
import pkg from "../package.json" with { type: "json" };
import { adb, portNumber } from "../../../shared/adb.js";
import { clientIdentity, enableStop, requestStop } from "./local.js";
import { backgroundLog, launch, showLogs, superviseUsb } from "./background.js";
import { lockPath, query, usage, validDevices, type Snapshot } from "./status.js";
import {
    adbControl,
    mixedControl,
    fastbootPrefix,
    usbControl,
    fingerprint,
    proof,
    protocolVersion,
    messages,
    writeMessage,
    type Challenge,
    type Hello,
    type Update,
    type UsbClosed,
    type UsbWebOpen,
} from "../../../shared/wire.js";

const command = process.argv[2];
if (
    command === "usb-adb-guardian" &&
    process.send &&
    process.platform === "linux" &&
    process.argv.length === 4
) {
    await guardAdb(portNumber(process.argv[3], 5037));
    process.exit(0);
}
if (command === "status" || command === "wait-ready") process.exit(await query(command));
function clientOptions() {
    const receiver = command === "usb-receiver";
    const localCommand = command === "stop" || command === "logs" ? command : undefined;
    const { values } = parseArgs({
        args: process.argv.slice(localCommand || receiver ? 3 : 2),
        options: {
            usbip: { type: "boolean" },
            mixed: { type: "boolean" },
            "usb-host": { type: "boolean" },
            slot: { type: "string" },
            uid: { type: "string" },
            daemon: { type: "boolean", short: "d" },
            server: { type: "string" },
            name: { type: "string" },
            group: { type: "string" },
            "adb-port": { type: "string" },
            help: { type: "boolean", short: "h" },
            version: { type: "boolean", short: "v" },
        },
    });
    if (values.help || values.version) {
        console.log(values.help ? usage : pkg.version);
        process.exit(0);
    }
    const adbPort = portNumber(values["adb-port"] ?? process.env.ANDROID_ADB_SERVER_PORT, 5037);
    if (!receiver && (values.slot !== undefined || values.uid !== undefined))
        throw Error("--slot and --uid are only for usb-receiver");
    if (localCommand) {
        if (
            values.daemon ||
            values.usbip ||
            values.mixed ||
            values["usb-host"] ||
            values.server !== undefined ||
            values.name !== undefined ||
            values.group !== undefined
        )
            throw Error(`${localCommand} only accepts --adb-port`);
        return { localCommand, adbPort } as const;
    }
    const mixed = !!values.mixed;
    const dedicated = values["usb-host"] || process.env.STAFF_DEVICE_USB_HOST === "1";
    if (
        mixed &&
        (dedicated ||
            receiver ||
            values.group !== undefined ||
            values.usbip ||
            process.env.STAFF_DEVICE_USBIP === "1" ||
            process.platform !== "linux")
    )
        throw Error(
            "--mixed requires an independent Linux client without --usb-host, --usbip, --group or usb-receiver",
        );
    const usbHost = mixed || dedicated;
    const usbip = !receiver && (values.usbip || process.env.STAFF_DEVICE_USBIP === "1");
    if (usbHost && (receiver || usbip || values.group !== undefined))
        throw Error("--usb-host cannot be used with --usbip, --group or usb-receiver");
    if (usbHost && process.platform !== "linux") throw Error("--usb-host requires Linux");
    const endpoint = /^([\w.-]+)(?::(\d+))?$/.exec(values.server ?? "");
    if (!endpoint || endpoint[1] === "0.0.0.0")
        throw Error("Specify --server HOST[:PORT] with a reachable host address");
    const name = values.name ?? hostname();
    if (!/^[-\w.]{1,64}$/.test(name))
        throw Error("Invalid --name (1-64 letters, digits, dots, hyphens or underscores)");
    if (values.group !== undefined && !validGroup(values.group))
        throw Error(
            "Invalid --group (1-64 ASCII letters, digits, dots, hyphens or underscores; start with a letter or digit)",
        );
    if (
        receiver &&
        (values.daemon || values.group || values.name || values.usbip || values["adb-port"])
    )
        throw Error("usb-receiver only accepts --server, --slot, --uid");
    if (usbip && (values.group || process.platform !== "linux"))
        throw Error("USB/IP requires an independent Linux client");
    return {
        usbip,
        usbHost,
        mixed,
        receiver,
        slot: values.slot ?? "",
        uid: Number(values.uid),
        localCommand: undefined,
        daemon: !!values.daemon,
        adbPort,
        host: endpoint[1].toLowerCase(),
        port: portNumber(endpoint[2], 9528),
        name,
        group: values.group,
    };
}
let options;
try {
    options = clientOptions();
} catch (error) {
    console.error(`staff-device-client: ${(error as Error).message}. Use --help for usage.`);
    process.exit(1);
}
if (options.localCommand) {
    const port = options.adbPort;
    process.exit(options.localCommand === "stop" ? await requestStop(port) : showLogs(port));
}
const { host, port, adbPort, name, group, daemon, usbip, usbHost, mixed } = options;
if (options.receiver) {
    try {
        await receiveUsb(host, port, options.slot, options.uid);
    } catch (error) {
        console.error(`USB receiver: ${(error as Error).message}`);
        process.exit(1);
    }
    // Keep the receiver in the foreground. Do not start a host ADB daemon.
    process.exit(0);
}
const supervised = daemon && (usbip || usbHost);
if (daemon) {
    if (!process.send || !process.env.STAFF_DEVICE_LAUNCHER) process.exit(await launch(adbPort));
    if (process.env.STAFF_DEVICE_LAUNCHER !== String(process.ppid)) process.exit(1);
    delete process.env.STAFF_DEVICE_LAUNCHER;
    if (supervised && process.env.STAFF_DEVICE_USB_WORKER !== "1") {
        try {
            process.exit(await superviseUsb(adbPort));
        } catch (error) {
            failStartup(`USB background startup failed: ${(error as Error).message}`);
        }
    }
    delete process.env.STAFF_DEVICE_USB_WORKER;
}
const recovering = supervised && usbHost && process.env.STAFF_DEVICE_USB_RESUME === "1";
delete process.env.STAFF_DEVICE_USB_RESUME;
function failStartup(error: string): never {
    if (daemon && process.connected) process.send?.({ error });
    console.error(error);
    process.exit(1);
}
function log(message: string) {
    if (!daemon) return console.error(message);
    try {
        backgroundLog(adbPort, message);
    } catch {
        if (process.connected && !control)
            failStartup("Cannot write private background log. Check STAFF_DEVICE_HOME/client.");
        // A full log volume must not interrupt a running device session.
    }
}
const address = `${host}:${port}`;
const run = promisify(execFile);
async function fastboot(action: "connect" | "disconnect", target: string) {
    await run(process.env.FASTBOOT_PATH || "fastboot", [action, target], {
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, ANDROID_SERIAL: undefined, FASTBOOT_DEVICE: undefined },
    });
}
const hostAdb = usbHost ? new HostAdb() : undefined;
const backendPort = mixed
    ? await privateAdbPort().catch(() => failStartup("No free loopback port for private adb"))
    : adbPort;
const usb =
    usbip || usbHost
        ? new UsbClient(backendPort, open, log, sendUsbStatus, hostAdb, mixed)
        : undefined;
const usbWeb = usb ? new UsbWebClient(usb, open) : undefined;
const shared = !usb || mixed ? new SharedAdb(open, !mixed) : undefined;
const controlName = mixed ? mixedControl : usb ? usbControl : adbControl;
const listeners = new Map<string, FastbootEndpoint>();
let control: Socket | undefined;
let latest: Update | undefined;
let lastUpdate = 0;
let stopping = false;
let status = "";
function report(message: string) {
    if (status === message) return;
    status = message;
    log(message);
}
function open(device: string, ready: (socket: Socket) => void) {
    const socket = usbHost
        ? connectUsbHost()
        : usb
          ? connect(receiverPath)
          : connect({ host, port });
    let stage = usbHost ? "USB host connect" : "TCP connect";
    const timer = setTimeout(
        () => socket.destroy(Error("handshake timeout; check Server version")),
        10000,
    );
    socket.once("close", () => clearTimeout(timer));
    socket.once("connect", () => {
        stage = "server challenge";
    });
    socket.on("error", error => {
        if (!stopping) report(`${address} ${stage}: ${error.message}`);
        socket.destroy();
    });
    messages(
        socket,
        input => {
            const offer = input as Challenge & { address?: string };
            if (usb && offer?.address !== address)
                return socket.destroy(Error("USB receiver --server mismatch"));
            if (
                offer?.v !== protocolVersion ||
                typeof offer.challenge !== "string" ||
                !/^[a-f0-9]{64}$/.test(offer.challenge)
            ) {
                socket.destroy(Error(`Expected Staff Device Server protocol v${protocolVersion}`));
                return;
            }
            // v2 alone predates scoped selection. Don't send a legacy hello or retry
            // an incompatible shared Server as if it were a transient network loss.
            if (device === adbControl && offer.adbControl !== adbControl) {
                report("Incompatible shared ADB Server. Use the matching Server build.");
                void stop(1);
                return;
            }
            clearTimeout(timer);
            stage = device === controlName ? "control channel" : "device channel";
            const hello: Omit<Hello, "signature"> = {
                v: protocolVersion,
                name,
                group,
                device,
                key,
            };
            const signature = sign(null, proof(offer.challenge, hello), privateKey).toString(
                "base64",
            );
            writeMessage(socket, { ...hello, signature });
            ready(socket);
            socket.resume();
        },
        true,
    );
    return socket;
}
class FastbootEndpoint {
    readonly server = createServer(socket => this.attach(socket));
    private active = new Set<Socket>();
    private pending: Promise<void> = Promise.resolve();
    private target = "";
    private online = false;
    private registered = false;
    constructor(readonly id: string) {
        this.server.on("error", error => {
            log(error.message);
            void stop(1);
        });
        this.server.listen(0, "127.0.0.1", () => {
            const addr = this.server.address();
            if (!addr || typeof addr === "string") return;
            this.target = `tcp:127.0.0.1:${addr.port}`;
            log(`Fastboot endpoint ${this.target} [${this.id.slice(0, 8)}]`);
            if (this.online) this.ensure();
        });
    }
    private attach(socket: Socket) {
        if (!this.online) {
            socket.destroy();
            return;
        }
        this.active.add(socket);
        socket.on("error", () => socket.destroy());
        const upstream = open(fastbootPrefix + this.id, stream => {
            if (socket.destroyed) {
                stream.destroy();
                return;
            }
            stream.pipe(socket);
            socket.pipe(stream);
        });
        upstream.on("close", () => socket.destroy());
        socket.on("close", () => {
            this.active.delete(socket);
            upstream.destroy();
        });
    }
    private ensure() {
        if (!this.target || this.active.size || this.registered) return;
        this.pending = this.pending
            .then(async () => {
                if (!this.online || this.active.size || this.registered) return;
                await fastboot("connect", this.target);
                this.registered = true;
            })
            .catch(() => {
                log(`Fastboot registration failed; check Platform Tools. Use -s ${this.target}`);
            });
    }
    setOnline(online: boolean) {
        const disconnect = this.online && !online;
        this.online = online;
        if (online) this.ensure();
        else if (disconnect) {
            for (const socket of this.active) socket.destroy();
            this.pending = this.pending
                .then(async () => {
                    this.registered = false;
                    if (this.target) await fastboot("disconnect", this.target);
                })
                .catch(() => log(`Could not remove local registration: ${this.target}`));
        }
    }
    close() {
        this.setOnline(false);
        this.server.close();
        return this.pending;
    }
}
function update(input: unknown) {
    if (stopping) return;
    const { v, state, devices } = input as Update;
    if (v !== protocolVersion) {
        report(`Incompatible server protocol. Expected v${protocolVersion}.`);
        void stop(1);
        return;
    }
    if (state === "revoked") {
        report("Access revoked");
        void stop(0);
        return;
    }
    if (
        !["pending", "approved"].includes(state) ||
        !validDevices(devices) ||
        (state === "pending" && devices.length)
    )
        throw Error("Invalid server state");
    const next = input as Update;
    const ids = next.usbDevices;
    if (controlName === adbControl) {
        if (
            !Array.isArray(next.adbOffline) ||
            next.usb !== undefined ||
            ids !== undefined ||
            next.usbFeedback !== undefined
        )
            throw Error("Expected shared ADB device list; check Server version");
    } else if (next.adbOffline !== undefined) throw Error("Unexpected offline ADB devices");
    if (mixed) {
        if (
            !Array.isArray(ids) ||
            ids.length > devices.length ||
            new Set(ids).size !== ids.length ||
            !ids.every(id => devices.some(d => d.id === id && !d.online && !d.fastboot)) ||
            next.usbFeedback !== true ||
            !Array.isArray(next.adb) ||
            !Array.isArray(next.usb) ||
            next.usb.some(t => next.adb!.some(a => a.serial === t.serial))
        )
            throw Error("Invalid mixed assignment");
    }
    // Remove obsolete mounts before publishing a new shared route (and vice
    // versa). No USB target can be inferred merely from an offline ADB row.
    usb?.sync(
        mixed ? devices.filter(d => ids!.includes(d.id)) : devices,
        next.usb,
        next.usbWeb === 1,
    );
    shared?.sync(devices, next.adb, mixed ? usb?.routes() : undefined, next.adbOffline);
    latest = next;
    lastUpdate = Date.now();
    if (usb && !mixed) {
        report(
            state === "pending"
                ? "Waiting for USB approval"
                : `USB approved: ${devices.length} assigned`,
        );
        return;
    }
    const online = devices.filter(d => d.online || d.fastboot).length;
    if (mixed)
        report(
            state === "pending"
                ? "Waiting for mixed approval"
                : `Mixed approved: ${devices.length - ids!.length} shared, ${ids!.length} USB assigned`,
        );
    else {
        const statuses = devices
            .filter(d => d.status)
            .map(d => `[${d.id.slice(0, 8)}] ${d.status}`);
        report(
            state === "pending"
                ? "Waiting for approval"
                : [`Approved: ${online}/${devices.length} online`, ...statuses].join(" "),
        );
    }
    // Only authorized Fastboot devices need a separate loopback TCP registration.
    const targets = new Set(devices.filter(d => d.fastboot).map(d => d.id));
    for (const [id, endpoint] of listeners) {
        if (!targets.has(id)) {
            listeners.delete(id);
            void endpoint.close();
        }
    }
    for (const id of targets) {
        const endpoint = listeners.get(id) ?? new FastbootEndpoint(id);
        listeners.set(id, endpoint);
        endpoint.setOnline(true);
    }
}
function sendUsbStatus(closed?: UsbClosed) {
    if (!usb || !latest || stopping) return;
    if (mixed) shared!.sync(latest.devices, latest.adb, usb.routes());
    if (!latest.usbFeedback || !control?.writable) return;
    // An independent control message survives a lost data-channel FIN. Older
    // Servers only understand status arrays, never send them a close event.
    if (closed && latest.usbClose === 1)
        control.write(JSON.stringify({ usbClosed: closed }) + "\n");
    control.write(usb.feedback());
}
function dial(startup?: { resolve(): void; reject(error: Error): void }) {
    if (stopping) return;
    let reason = "connection closed before challenge";
    const socket = open(controlName, stream => {
        if (!mixed) {
            startup?.resolve();
            startup = undefined;
        }
        lastUpdate = Date.now();
        // A challenge alone isn't a lease. The remote may still be draining a
        // previous session and some proxies do not propagate its close promptly.
        const first = setTimeout(() => stream.destroy(), 6000);
        messages(stream, input => {
            // A one-shot invitation is not an assignment or a lease heartbeat.
            if (input && typeof input === "object" && "usbOpen" in input) {
                if (
                    !stopping &&
                    control === stream &&
                    latest?.state === "approved" &&
                    latest.usbWeb === 1
                )
                    usbWeb?.accept(input.usbOpen as UsbWebOpen);
                return;
            }
            clearTimeout(first);
            update(input);
            // Old receivers and shared-only Servers can offer a v2 challenge
            // but cannot accept this control type. Require its first snapshot.
            if (mixed && !stopping) {
                startup?.resolve();
                startup = undefined;
            }
        });
        const beat = setInterval(() => {
            if (stopping) return;
            if (Date.now() - lastUpdate > 20000) stream.destroy();
            else stream.write("\n");
        }, 5000);
        stream.once("close", () => {
            clearTimeout(first);
            clearInterval(beat);
        });
    });
    control = socket;
    if (startup)
        socket.once("error", error => {
            reason = error.message;
        });
    socket.once("close", () => {
        if (startup)
            return startup.reject(
                Error(
                    `USB host handshake with ${address} failed (${reason}). Check the host service and upstream Server.`,
                ),
            );
        latest = undefined;
        shared?.sync([], []);
        usb?.sync([], []);
        if (stopping) return;
        for (const endpoint of listeners.values()) endpoint.setOnline(false);
        report(`Server ${address} disconnected, retrying in 3s`);
        setTimeout(dial, 3000);
    });
}
async function stop(code: number, reply?: Socket) {
    if (stopping) return reply?.destroy();
    stopping = true;
    shared?.close();
    usb?.sync([], []);
    const current = control;
    // EOT distinguishes a deliberate shutdown from a reconnectable network drop.
    const closing = [...listeners.values()].map(e => e.close());
    if (hostAdb) closing.push(hostAdb.stop());
    if (code === 0 && current?.writable && latest) {
        current.setTimeout(1500, () => current.destroy());
        closing.push(
            once(current, "close").then(
                () => {},
                () => {},
            ),
        );
        current.end("\x04");
    } else current?.destroy();
    await Promise.all(closing);
    if (reply && !reply.destroyed)
        await new Promise<void>(resolve => reply.end("stopped", resolve));
    process.exit(code);
}
// The lock can be reached by other local users. Never send credentials, the
// connection settings or raw control messages, and never accept commands.
function snapshot(): Snapshot {
    const age = Date.now() - lastUpdate;
    if (stopping || !control?.readable || !latest || age < 0 || age > 10000)
        return { state: "disconnected", devices: [] };
    if (latest.state !== "approved") return { state: "pending", devices: [] };
    return {
        state: "approved",
        devices: latest.devices.map(({ id, online, fastboot, status, model, bootId }) => {
            const target = shared?.target(id);
            if (usb && (!mixed || latest?.usbDevices?.includes(id)))
                return {
                    id,
                    mode: mixed ? ("usb" as const) : undefined,
                    model: model ?? "",
                    online: false,
                    fastboot: false,
                    status: status ?? "waiting",
                    bootId: "",
                    adb: "",
                    active: false,
                    ...usb.view(id, target),
                };
            return {
                id,
                mode: mixed ? ("shared" as const) : undefined,
                online,
                fastboot: fastboot ?? false,
                status: status ?? "unknown",
                model: model ?? "",
                bootId: online ? (bootId ?? "") : "",
                adb: target?.serial ?? latest?.adbOffline?.find(d => d.id === id)?.serial ?? "",
                localTransport: target?.transport,
                active: !!target,
            };
        }),
    };
}
const lock = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(2000, () => socket.destroy());
    socket.end(JSON.stringify(snapshot()));
});
lock.listen(lockPath(adbPort));
await once(lock, "listening").catch(() => {
    failStartup("Another client is using this ADB server");
});
let identity;
try {
    identity = clientIdentity(address, adbPort, usb ? controlName : group);
} catch {
    failStartup(
        "Cannot load or save client identity. Check STAFF_DEVICE_HOME/client, key integrity and owner-only permissions.",
    );
}
const { privateKey, publicKey } = identity;
const encoded = publicKey.export({ format: "der", type: "spki" });
const key = encoded.toString("base64");
process.on("SIGTERM", () => void stop(0));
process.on("SIGINT", () => void stop(0));
if (supervised) process.once("disconnect", () => void stop(0));
else
    await enableStop(adbPort, reply => void stop(0, reply)).catch(() => {
        if (daemon)
            failStartup("Cannot enable local stop command. Check STAFF_DEVICE_HOME permissions.");
        console.error(
            "Cannot enable local stop command. Check STAFF_DEVICE_HOME permissions or use SIGTERM.",
        );
    });
if (hostAdb) {
    try {
        if (recovering) log("Resuming USB client; waiting for the private USB host socket");
        await requestUsbHost(adbPort, recovering);
        if (mixed) await shared!.listen(adbPort);
        await hostAdb.start(
            backendPort,
            message => {
                if (mixed) sendUsbStatus();
                log(message);
            },
            error => {
                if (stopping) return;
                log(error);
                void stop(1);
            },
        );
        // The first launch requires a verified host challenge, not approval. A
        // supervised replacement keeps retrying even if the upstream is offline.
        if (!recovering) await new Promise<void>((resolve, reject) => dial({ resolve, reject }));
        if (!hostAdb.signal) throw Error("Private adb exited during startup");
    } catch (error) {
        await hostAdb.stop();
        if (!stopping) failStartup((error as Error).message);
    }
} else if (usb) {
    if (!lstatSync(receiverPath, { throwIfNoEntry: false })?.isSocket())
        failStartup("Mount the dedicated USB receiver slot at /dev/bus/usb first.");
    process.env.ADB_LIBUSB = "0";
    try {
        await adb(adbPort, "start-server");
        if (
            (await adb(adbPort, "devices"))
                .split("\n")
                .slice(1)
                .some(line => line.trim())
        ) {
            failStartup(
                "Local ADB already has devices. Use a dedicated execution environment or an empty ADB server via --adb-port.",
            );
        }
    } catch {
        failStartup("Cannot start local adb. Check Platform Tools, ADB_PATH and --adb-port.");
    }
} else if (shared) {
    await shared
        .listen(adbPort)
        .catch(() =>
            failStartup(
                `Cannot bind 127.0.0.1:${adbPort}. Leave existing ADB running; choose a free --adb-port or use a dedicated container.`,
            ),
        );
}
// A stop during the initial challenge must not acknowledge a successful launch.
if (!stopping) {
    const clientFingerprint = `Client ${name} SHA256 ${fingerprint(encoded)}`;
    log(`Staff Device Bridge Client ${pkg.version} (protocol v${protocolVersion})`);
    log(clientFingerprint);
    if (group !== undefined) log(`Requested permission group: ${group}`);
    if (!hostAdb || recovering) dial();
    if (daemon) {
        if (!process.connected) await stop(1);
        process.send!({ fingerprint: clientFingerprint }, (error: Error | null) => {
            if (error) void stop(1);
            else if (!supervised && process.connected) process.disconnect();
        });
    }
}
