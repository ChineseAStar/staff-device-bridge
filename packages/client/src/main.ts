#!/usr/bin/env node
import { execFile } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { connect, type TLSSocket } from "node:tls";
import { parseArgs, promisify } from "node:util";
import { hostname } from "node:os";
import { once } from "node:events";
import pkg from "../package.json" with { type: "json" };
import { adb, portNumber } from "../../../shared/adb.js";
import { lockPath, query, usage, validDevices, type Snapshot } from "./status.js";
import {
    fastbootPrefix,
    fingerprint,
    proof,
    protocolVersion,
    messages,
    writeMessage,
    type Update,
} from "../../../shared/wire.js";

const command = process.argv[2];
if (command === "status" || command === "wait-ready") process.exit(await query(command));
const { values } = parseArgs({
    options: {
        server: { type: "string" },
        pin: { type: "string" },
        name: { type: "string", default: hostname() },
        "adb-port": { type: "string" },
        help: { type: "boolean" },
        version: { type: "boolean" },
    },
});
if (values.version) {
    console.log(pkg.version);
    process.exit(0);
}
if (values.help || !values.server || !values.pin) {
    console.error(usage);
    process.exit(values.help ? 0 : 1);
}
const { name, pin } = values;
const endpoint = /^([\w.-]+):(\d+)$/.exec(values.server);
if (!endpoint || !/^[-\w.]{1,64}$/.test(name) || !/^[a-f\d]{64}$/i.test(pin))
    throw Error("Invalid server, name or fingerprint");
const host = endpoint[1];
const port = portNumber(endpoint[2], 9528);
const adbPort = portNumber(values["adb-port"] ?? process.env.ANDROID_ADB_SERVER_PORT, 5037);
const local = (...args: string[]) => adb(adbPort, ...args);
const run = promisify(execFile);
async function fastboot(action: "connect" | "disconnect", target: string) {
    await run(process.env.FASTBOOT_PATH || "fastboot", [action, target], {
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, ANDROID_SERIAL: undefined, FASTBOOT_DEVICE: undefined },
    });
}
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const encoded = publicKey.export({ format: "der", type: "spki" });
const key = encoded.toString("base64");
const listeners = new Map<string, Endpoint>();
let control: TLSSocket | undefined;
let latest: Update | undefined;
let lastUpdate = 0;
let stopping = false;
let status = "";
function report(message: string) {
    if (status === message) return;
    status = message;
    console.error(message);
}
function open(device: string | null, ready: (socket: TLSSocket) => void) {
    // A self-signed server is authenticated by its exact pinned certificate, before any application data.
    const socket = connect({ host, port, minVersion: "TLSv1.3", rejectUnauthorized: false }, () => {
        if (fingerprint(socket.getPeerCertificate().raw) !== pin!.toLowerCase()) {
            socket.destroy();
            report("Certificate mismatch. Verify --pin on the host.");
            void stop(1);
            return;
        }
        socket.setTimeout(device ? 0 : 20000);
        const signature = sign(null, proof(socket, name, device), privateKey).toString("base64");
        writeMessage(socket, { v: protocolVersion, name, device, key, signature });
        ready(socket);
    });
    socket.setTimeout(10000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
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
            console.error(error.message);
            void stop(1);
        });
        this.server.listen(0, "127.0.0.1", () => {
            const addr = this.server.address();
            if (!addr || typeof addr === "string") return;
            this.target = `127.0.0.1:${addr.port}`;
            if (this.boot) this.target = `tcp:${this.target}`;
            const label = this.boot ? "Fastboot" : "ADB";
            const key = this.boot ? this.id.slice(fastbootPrefix.length) : this.id;
            console.error(`${label} endpoint ${this.target} [${key.slice(0, 8)}]`);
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
                    console.error("Waiting for ADB:", this.target);
            })
            .catch(() => {
                console.error(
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
                .catch(() => console.error("Could not remove local registration:", this.target));
        }
    }
    close() {
        this.setOnline(false);
        this.server.close();
        return this.pending;
    }
}
function update(input: unknown) {
    const { v = 1, state, devices } = input as Update;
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
    latest = { state, devices };
    lastUpdate = Date.now();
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
        targets.set(device.id, device.online);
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
function dial() {
    if (stopping) return;
    const socket = open(null, stream => {
        lastUpdate = Date.now();
        messages(stream, update);
        const beat = setInterval(() => {
            if (Date.now() - lastUpdate > 20000) stream.destroy();
            else stream.write("\n");
        }, 5000);
        stream.once("close", () => clearInterval(beat));
    });
    control = socket;
    socket.once("close", () => {
        latest = undefined;
        if (stopping) return;
        for (const endpoint of listeners.values()) endpoint.setOnline(false);
        report("Server disconnected, retrying");
        setTimeout(dial, 3000);
    });
}
async function stop(code: number) {
    if (stopping) return;
    stopping = true;
    control?.destroy();
    await Promise.all([...listeners.values()].map(e => e.close()));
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
            const endpoint = listeners.get(id)!;
            return {
                id,
                online,
                fastboot: fastboot ?? false,
                status: status ?? "unknown",
                model: model ?? "",
                bootId: online ? (bootId ?? "") : "",
                adb: endpoint.address,
                active: endpoint.connected,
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
    console.error("Another client is using this ADB server");
    process.exit(1);
});
process.on("SIGTERM", () => void stop(0));
process.on("SIGINT", () => void stop(0));
try {
    await local("start-server");
    if (
        (await local("devices"))
            .split("\n")
            .slice(1)
            .some(line => line.trim())
    ) {
        console.error(
            "Local ADB already has devices. Use a dedicated execution environment or an empty ADB server via --adb-port.",
        );
        process.exit(1);
    }
} catch {
    console.error("Cannot start local adb. Check Platform Tools, ADB_PATH and --adb-port.");
    process.exit(1);
}
console.error(`Staff Device Bridge Client ${pkg.version} (protocol v${protocolVersion})`);
console.error(`Client ${name} SHA256 ${fingerprint(encoded)}`);
dial();
