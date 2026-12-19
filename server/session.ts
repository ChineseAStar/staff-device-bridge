import { createPublicKey, verify } from "node:crypto";
import type { TLSSocket } from "node:tls";
import {
    type Hello,
    fastbootPrefix,
    fingerprint,
    proof,
    messages,
    writeMessage,
} from "../shared/wire.js";
import type { ClientView } from "../shared/admin.js";
import { Devices } from "./devices.js";
import { bridge } from "./adb/bridge.js";

interface Lease extends ClientView {
    control: TLSSocket;
    streams: Map<TLSSocket, { device: string; transport: number | "fastboot" }>;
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
    readonly controlling = new Set<string>();
    private leases = new Map<string, Lease>();
    constructor(readonly devices: Devices) {
        setInterval(() => this.sync(), 5000).unref();
    }
    list(): ClientView[] {
        return Array.from(
            this.leases.values(),
            ({ id, name, address, online, devices, fastboot }) => ({
                id,
                name,
                address,
                online,
                devices,
                fastboot,
            }),
        );
    }
    owner(device: string) {
        return [...this.leases.values()].find(l => l.devices.includes(device));
    }
    private transport(lease: Lease, id: string) {
        const entry = this.devices.entries.get(id);
        if (
            !lease.online ||
            !lease.devices.includes(id) ||
            !entry ||
            entry.paused ||
            this.controlling.has(id)
        )
            return;
        if (entry.state === "device") return entry.transport;
        if (
            this.devices.fastboot &&
            entry.state === "fastboot" &&
            !entry.remote &&
            lease.fastboot.includes(id)
        )
            return "fastboot";
    }
    assign(id: string, devices: string[], fastboot: string[] = []) {
        const lease = this.leases.get(id);
        if (
            !lease?.online ||
            !devices.length ||
            devices.length > 32 ||
            new Set(devices).size !== devices.length
        )
            throw Error("请选择在线的申请和设备");
        if (
            fastboot.length &&
            (!this.devices.fastboot ||
                fastboot.some(
                    key => !devices.includes(key) || this.devices.entries.get(key)?.remote,
                ))
        ) {
            throw Error("Fastboot 仅可授权给选中的本地 USB 设备");
        }
        const hardware = new Set<string>();
        for (const key of devices) {
            const entry = this.devices.entries.get(key);
            if (
                entry?.state === "fastboot" &&
                !lease.devices.includes(key) &&
                !fastboot.includes(key)
            ) {
                throw Error("设备处于 Fastboot，请单独勾选查询和重启权限，或等待设备返回 Android");
            }
            if (
                !entry?.hardware ||
                (!lease.devices.includes(key) &&
                    entry.state !== "device" &&
                    entry.state !== "fastboot")
            )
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
        lease.fastboot = fastboot;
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
                if (this.transport(lease, device) !== transport) socket.destroy();
            }
            if (!lease.online) continue;
            writeMessage(lease.control, {
                state: lease.devices.length ? "approved" : "pending",
                devices: lease.devices.map(id => {
                    const transport = this.transport(lease, id);
                    return {
                        id,
                        online: typeof transport === "number",
                        fastboot: transport === "fastboot",
                    };
                }),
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
                    const boot = device.startsWith(fastbootPrefix);
                    const key = boot ? device.slice(fastbootPrefix.length) : device;
                    const entry = this.devices.entries.get(key);
                    const transport = prior && this.transport(prior, key);
                    if (
                        !prior ||
                        !entry ||
                        !transport ||
                        boot !== (transport === "fastboot") ||
                        prior.streams.size >= 64
                    ) {
                        socket.destroy();
                        return;
                    }
                    socket.setTimeout(0);
                    prior.streams.set(socket, { device: key, transport });
                    socket.once("close", () => prior.streams.delete(socket));
                    if (transport === "fastboot") {
                        if (!this.devices.fastboot) return socket.destroy();
                        void this.devices.fastboot.serve(socket, entry.serial);
                    } else {
                        bridge(socket, transport, this.devices.port, entry.features, () =>
                            prior.fastboot.includes(key),
                        );
                    }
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
                    fastboot: prior?.fastboot ?? [],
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
