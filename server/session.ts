import { createPublicKey, verify } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { type Hello, fingerprint, proof, messages, writeMessage } from "../shared/wire.js";
import type { ClientView } from "../shared/admin.js";
import { Devices } from "./devices.js";
import { bridge } from "./adb/bridge.js";

interface Lease extends ClientView {
    control: TLSSocket;
    streams: Map<TLSSocket, { device: string; transport: number }>;
    expires: number;
}
function authenticate(socket: TLSSocket, input: unknown) {
    const h = input as Hello;
    if (
        h?.v !== 1 ||
        typeof h.key !== "string" ||
        typeof h.signature !== "string" ||
        typeof h.name !== "string" ||
        !/^[-\w.]{1,64}$/.test(h.name) ||
        !(h.device === null || typeof h.device === "string")
    )
        throw Error("Invalid header");
    const raw = Buffer.from(h.key, "base64");
    if (raw.length !== 44) throw Error("Invalid key");
    const key = createPublicKey({ key: raw, type: "spki", format: "der" });
    if (
        key.asymmetricKeyType !== "ed25519" ||
        !verify(null, proof(socket, h.name, h.device), key, Buffer.from(h.signature, "base64"))
    )
        throw Error("Invalid identity");
    return { id: fingerprint(raw), name: h.name, device: h.device };
}
export class Sessions {
    private leases = new Map<string, Lease>();
    constructor(readonly devices: Devices) {
        setInterval(() => this.sync(), 5000).unref();
    }
    list(): ClientView[] {
        return Array.from(this.leases.values(), ({ id, name, address, online, devices }) => ({
            id,
            name,
            address,
            online,
            devices,
        }));
    }
    owner(device: string) {
        return [...this.leases.values()].find(l => l.devices.includes(device));
    }
    private target(lease: Lease, id: string) {
        const entry = this.devices.entries.get(id);
        if (
            lease.online &&
            lease.devices.includes(id) &&
            entry?.state === "device" &&
            !entry.paused &&
            entry.transport
        )
            return entry;
    }
    assign(id: string, devices: string[]) {
        const lease = this.leases.get(id);
        if (
            !lease?.online ||
            !devices.length ||
            devices.length > 32 ||
            new Set(devices).size !== devices.length
        )
            throw Error("请选择在线的申请和设备");
        const hardware = new Set<string>();
        for (const key of devices) {
            const entry = this.devices.entries.get(key);
            if (!entry?.hardware || (!lease.devices.includes(key) && entry.state !== "device"))
                throw Error("设备不在线或身份不明");
            const serial = entry.hardware;
            if (
                hardware.has(serial) ||
                [...this.leases.values()].some(
                    other =>
                        other !== lease &&
                        other.devices.some(d => this.devices.entries.get(d)?.hardware === serial),
                )
            )
                throw Error("同一手机已分配");
            hardware.add(serial);
        }
        lease.devices = devices;
        lease.expires = Infinity;
        this.sync();
    }
    revoke(id: string) {
        const lease = this.leases.get(id);
        if (!lease) return;
        this.leases.delete(id);
        for (const socket of lease.streams.keys()) socket.destroy();
        if (lease.online) {
            writeMessage(lease.control, { state: "revoked", devices: [] });
            lease.control.end();
        }
    }
    sync() {
        for (const lease of this.leases.values()) {
            if (Date.now() >= lease.expires) {
                this.revoke(lease.id);
                continue;
            }
            for (const [socket, { device, transport }] of lease.streams) {
                if (this.target(lease, device)?.transport !== transport) socket.destroy();
            }
            if (!lease.online) continue;
            writeMessage(lease.control, {
                state: lease.devices.length ? "approved" : "pending",
                devices: lease.devices.map(id => ({ id, online: !!this.target(lease, id) })),
            });
        }
    }
    accept(socket: TLSSocket) {
        socket.on("error", () => socket.destroy());
        socket.setTimeout(8000, () => socket.destroy());
        messages(
            socket,
            input => {
                const { id, name, device } = authenticate(socket, input);
                const prior = this.leases.get(id);
                if (prior && prior.expires <= Date.now()) {
                    this.revoke(id);
                    socket.destroy();
                    return;
                }
                if (device !== null) {
                    const entry = prior && this.target(prior, device);
                    if (!prior || !entry?.transport || prior.streams.size >= 64) {
                        socket.destroy();
                        return;
                    }
                    socket.setTimeout(0);
                    prior.streams.set(socket, { device, transport: entry.transport });
                    socket.once("close", () => prior.streams.delete(socket));
                    bridge(socket, entry.transport, this.devices.port, entry.features);
                    return;
                }
                if (prior?.online || (!prior && this.leases.size >= 64)) {
                    socket.destroy();
                    return;
                }
                const devices = prior?.devices ?? [];
                const lease: Lease = {
                    control: socket,
                    id,
                    name,
                    address: socket.remoteAddress || "",
                    online: true,
                    devices,
                    streams: new Map(),
                    expires: devices.length ? Infinity : Date.now() + 300000,
                };
                this.leases.set(id, lease);
                socket.setTimeout(20000);
                let lastBeat = Date.now();
                const check = setInterval(() => {
                    if (Date.now() - lastBeat > 20000) socket.destroy();
                }, 5000);
                socket.on("data", chunk => {
                    if (!/^\n+$/.test(chunk.toString())) socket.destroy();
                    else lastBeat = Date.now();
                });
                socket.once("close", () => {
                    clearInterval(check);
                    lease.online = false;
                    lease.expires = Math.min(lease.expires, Date.now() + 120000);
                    for (const channel of lease.streams.keys()) channel.destroy();
                });
                socket.resume();
                this.sync();
            },
            true,
        );
    }
}
