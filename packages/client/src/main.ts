#!/usr/bin/env node
import { validGroup } from "../../../shared/client.js";
import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { SharedAdb } from "./adb-server.js";
import { UsbClient } from "./usb-client.js";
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
} from "../../../shared/wire.js";

const command = process.argv[2];
if (command === "status" || command === "wait-ready") process.exit(await query(command));
function clientOptions() {
    const receiver = command === "usb-receiver";
    const localCommand = command === "stop" || command === "logs" ? command : undefined;
    const { values } = parseArgs({
        args: process.argv.slice(localCommand || receiver ? 3 : 2),
        options: {
            "adb-server": { type: "boolean" },
            usbip: { type: "boolean" },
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
    const adbServer = !!values["adb-server"];
    const adbPort = portNumber(values["adb-port"] ?? process.env.ANDROID_ADB_SERVER_PORT, 5037);
    if (!receiver && (values.slot !== undefined || values.uid !== undefined))
        throw Error("--slot and --uid are only for usb-receiver");
    if (localCommand) {
        if (
            adbServer ||
            values.daemon ||
            values.usbip ||
            values.server !== undefined ||
            values.name !== undefined ||
            values.group !== undefined
        )
            throw Error(`${localCommand} only accepts --adb-port`);
        return { localCommand, adbPort } as const;
    }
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
    const usbip = !receiver && (values.usbip || process.env.STAFF_DEVICE_USBIP === "1");
    if (adbServer && (usbip || receiver))
        throw Error("--adb-server cannot be combined with USB/IP");
    if (usbip && (values.group || process.platform !== "linux"))
        throw Error("USB/IP requires an independent Linux client");
    return {
        usbip,
        adbServer,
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
const { host, port, adbPort, name, group, daemon, usbip } = options;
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
const supervised = daemon && usbip;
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
const local = (...args: string[]) => adb(adbPort, ...args);
const run = promisify(execFile);
async function fastboot(action: "connect" | "disconnect", target: string) {
    await run(process.env.FASTBOOT_PATH || "fastboot", [action, target], {
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, ANDROID_SERIAL: undefined, FASTBOOT_DEVICE: undefined },
    });
}
const shared = options.adbServer ? new SharedAdb(open) : undefined;
const usb = usbip ? new UsbClient(adbPort, open, log, sendUsbStatus) : undefined;
const listeners = new Map<string, Endpoint>();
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
function open(device: string | null, ready: (socket: Socket) => void) {
    const socket = usb ? connect(receiverPath) : connect({ host, port });
    let stage = "TCP connect";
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
            clearTimeout(timer);
            stage = device ? "device channel" : "control channel";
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
class Endpoint {
    readonly server = createServer(socket => this.attach(socket));
    private active = new Set<Socket>();
    private pending: Promise<void> = Promise.resolve();
    private target = "";
    private online = false;
    private readonly boot: boolean;
    private registered = false;
    constructor(readonly id: string) {
        this.boot = id.startsWith(fastbootPrefix);
        this.server.on("error", error => {
            log(error.message);
            void stop(1);
        });
        this.server.listen(0, "127.0.0.1", () => {
            const addr = this.server.address();
            if (!addr || typeof addr === "string") return;
            this.target = `127.0.0.1:${addr.port}`;
            if (this.boot) this.target = `tcp:${this.target}`;
            const label = this.boot ? "Fastboot" : "ADB";
            const key = this.boot ? this.id.slice(fastbootPrefix.length) : this.id;
            log(`${label} endpoint ${this.target} [${key.slice(0, 8)}]`);
            if (this.online) this.ensure();
        });
    }
    get address() {
        return this.target;
    }
    get connected() {
        // A listener (or even an accepted socket) is not a live ADB transport.
        return this.online && [...this.active].some(s => !s.destroyed && s.bytesWritten > 0);
    }
    private attach(socket: Socket) {
        if (!this.online) {
            socket.destroy();
            return;
        }
        this.active.add(socket);
        socket.on("error", () => socket.destroy());
        const upstream = open(this.id, stream => {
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
                if (this.boot) {
                    await fastboot("connect", this.target);
                    this.registered = true;
                    return;
                }
                const output = await local("connect", this.target);
                if (!/^(already )?connected to /.test(output))
                    log(`Waiting for ADB: ${this.target}`);
            })
            .catch(() => {
                log(
                    this.boot
                        ? "Fastboot registration failed; check Platform Tools. Use -s " +
                              this.target
                        : "Cannot reach local ADB, retrying",
                );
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
                    if (!this.target) return;
                    if (this.boot) await fastboot("disconnect", this.target);
                    else await local("disconnect", this.target);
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
    usb?.sync(devices, (input as Update).usb);
    shared?.sync(devices, (input as Update).adb);
    latest = {
        v,
        state,
        devices,
        usbFeedback: (input as Update).usbFeedback === true ? true : undefined,
    };
    lastUpdate = Date.now();
    if (usb) {
        report(
            state === "pending"
                ? "Waiting for USB approval"
                : `USB approved: ${devices.length} assigned`,
        );
        return;
    }
    const online = devices.filter(d => d.online || d.fastboot).length;
    const statuses = devices.filter(d => d.status).map(d => `[${d.id.slice(0, 8)}] ${d.status}`);
    report(
        state === "pending"
            ? "Waiting for approval"
            : [`Approved: ${online}/${devices.length} online`, ...statuses].join(" "),
    );
    // Keep the ADB address stable even across a bootloader excursion. Fastboot is
    // registered separately and removed when the mode or authorization changes.
    const targets = new Map<string, boolean>();
    for (const device of devices) {
        if (!shared) targets.set(device.id, device.online);
        if (device.fastboot) targets.set(fastbootPrefix + device.id, true);
    }
    for (const [id, endpoint] of listeners) {
        if (!targets.has(id)) {
            listeners.delete(id);
            void endpoint.close();
        }
    }
    for (const [id, online] of targets) {
        const endpoint = listeners.get(id) ?? new Endpoint(id);
        listeners.set(id, endpoint);
        endpoint.setOnline(online);
    }
}
function sendUsbStatus() {
    if (usb && latest?.usbFeedback && !stopping && control?.writable) control.write(usb.feedback());
}
function dial() {
    if (stopping) return;
    const channel = shared ? adbControl : null;
    const socket = open(usb ? usbControl : channel, stream => {
        lastUpdate = Date.now();
        // A challenge alone isn't a lease. The remote may still be draining a
        // previous session and some proxies do not propagate its close promptly.
        const first = (usb || shared) && setTimeout(() => stream.destroy(), 6000);
        messages(stream, input => {
            clearTimeout(first);
            update(input);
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
    socket.once("close", () => {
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
            if (usb)
                return {
                    id,
                    model: model ?? "",
                    online: false,
                    fastboot: false,
                    status: status ?? "waiting",
                    bootId: "",
                    adb: "",
                    active: false,
                    ...usb.view(id),
                };
            const endpoint = listeners.get(id);
            const target = shared?.target(id);
            return {
                id,
                online,
                fastboot: fastboot ?? false,
                status: status ?? "unknown",
                model: model ?? "",
                bootId: online ? (bootId ?? "") : "",
                adb: endpoint?.address ?? target?.serial ?? "",
                localTransport: target?.transport,
                active: endpoint?.connected ?? !!target,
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
    identity = clientIdentity(address, adbPort, usb ? usbControl : group);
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
if (usb) {
    if (!lstatSync(receiverPath, { throwIfNoEntry: false })?.isSocket())
        failStartup("Mount the dedicated USB receiver slot at /dev/bus/usb first.");
    process.env.ADB_LIBUSB = "0";
}
if (shared) {
    await shared
        .listen(adbPort)
        .catch(() =>
            failStartup(
                `Cannot bind 127.0.0.1:${adbPort}. Leave existing ADB running; choose a free --adb-port or use a dedicated container.`,
            ),
        );
} else {
    try {
        await local("start-server");
        if (
            (await local("devices"))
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
}
const clientFingerprint = `Client ${name} SHA256 ${fingerprint(encoded)}`;
log(`Staff Device Bridge Client ${pkg.version} (protocol v${protocolVersion})`);
log(clientFingerprint);
if (group !== undefined) log(`Requested permission group: ${group}`);
dial();
if (daemon) {
    if (!process.connected) await stop(1);
    process.send!({ fingerprint: clientFingerprint }, (error: Error | null) => {
        if (error) void stop(1);
        else if (!supervised && process.connected) process.disconnect();
    });
}
