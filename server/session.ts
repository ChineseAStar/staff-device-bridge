import { createPublicKey, verify } from "node:crypto";
import type { TLSSocket } from "node:tls";
import {
    type Hello,
    fastbootPrefix,
    fingerprint,
    proof,
    protocolVersion,
    messages,
    writeMessage,
} from "../shared/wire.js";
import { validateExtensions } from "./extensions.js";
import type { ClientView, Extensions } from "../shared/admin.js";
import { Devices } from "./devices.js";
import { bridge } from "./adb/bridge.js";

interface Lease extends ClientView {
    control: TLSSocket;
    streams: Map<TLSSocket, { device: string; transport: number | string; close(): void }>;
    expires: number;
}
function clearBootExtensions(lease: Lease, device: string) {
    const rules = lease.extensions[device];
    if (!rules) return;
    if (rules.adb.length) rules.fastboot = [];
    else delete lease.extensions[device];
}
function authenticate(socket: TLSSocket, input: unknown) {
    const h = input as Hello;
    if (
        h?.v !== protocolVersion ||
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
    // Record IDs identify individual connections; a physical phone can have both USB and TCP.
    private readonly controlling = new Set<string>();
    private readonly paused = new Set<string>();
    private leases = new Map<string, Lease>();
    constructor(readonly devices: Devices) {
        setInterval(() => this.sync(), 5000).unref();
    }
    list(): ClientView[] {
        return Array.from(
            this.leases.values(),
            ({ id, name, address, online, devices, fastboot, extensions }) => ({
                id,
                name,
                address,
                online,
                devices,
                fastboot,
                extensions,
            }),
        );
    }
    owner(device: string) {
        return [...this.leases.values()].find(l => l.devices.includes(device));
    }
    physicalOwner(id: string) {
        const serial = this.devices.entries.get(id)?.hardware;
        if (!serial) return;
        return [...this.leases.values()].find(l =>
            l.devices.some(key => this.devices.entries.get(key)?.hardware === serial),
        );
    }
    controlled(id: string) {
        const serial = this.devices.entries.get(id)?.hardware;
        return !!serial && this.controlling.has(serial);
    }
    startControl(id: string) {
        const serial = this.devices.entries.get(id)?.hardware;
        if (!serial || this.controlling.has(serial)) throw Error("设备已有控制会话或身份未确认");
        this.controlling.add(serial);
        this.sync();
        return () => {
            this.controlling.delete(serial);
            this.sync();
        };
    }
    pause(id: string, paused: boolean) {
        const serial = this.devices.entries.get(id)?.hardware;
        if (!serial) throw Error("设备身份未确认");
        if (paused) this.paused.add(serial);
        else this.paused.delete(serial);
        this.sync();
    }
    private transport(lease: Lease, id: string) {
        const entry = this.devices.entries.get(id);
        if (
            !lease.online ||
            !lease.devices.includes(id) ||
            !entry ||
            entry.paused ||
            this.controlled(id)
        )
            return;
        if (entry.state === "device") return entry.transport;
        if (
            this.devices.fastboot &&
            entry.state === "fastboot" &&
            !entry.remote &&
            lease.fastboot.includes(id)
        )
            return entry.bootSerial;
    }
    setExtensions(client: string, device: string, rules: Extensions, usb: boolean) {
        const lease = this.leases.get(client);
        if (!lease?.online || !lease.devices.includes(device))
            throw Error("请先授权在线客户端使用此设备");
        const next = validateExtensions(rules);
        if (
            next.fastboot.length &&
            (!usb || !this.devices.fastboot || !lease.fastboot.includes(device))
        )
            throw Error("请先启用 USB 扩展并授予 Fastboot 权限");
        const old = lease.extensions[device];
        if (next.adb.length || next.fastboot.length) lease.extensions[device] = next;
        else delete lease.extensions[device];
        // Existing channels hold an immutable grant snapshot. Invalidate on change,
        // including outstanding ADB streams and queued USB operations.
        for (const stream of lease.streams.values()) {
            if (stream.device !== device) continue;
            const key = typeof stream.transport === "number" ? "adb" : "fastboot";
            if (JSON.stringify(old?.[key] ?? []) !== JSON.stringify(next[key])) stream.close();
        }
        this.sync();
    }
    disableFastboot() {
        for (const lease of this.leases.values()) {
            lease.fastboot = [];
            for (const key of Object.keys(lease.extensions)) clearBootExtensions(lease, key);
        }
        this.sync();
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
        for (const key of Object.keys(lease.extensions)) {
            if (!devices.includes(key)) delete lease.extensions[key];
            else if (!fastboot.includes(key)) clearBootExtensions(lease, key);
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
        for (const key of lease.devices) {
            const entry = this.devices.entries.get(key);
            if (entry?.connection) this.devices.setAssigned(entry, false);
        }
        for (const stream of lease.streams.values()) stream.close();
        if (lease.online) {
            writeMessage(lease.control, { v: protocolVersion, state: "revoked", devices: [] });
            lease.control.end();
        }
    }
    private status(id: string) {
        const d = this.devices.entries.get(id);
        if (!d) return "offline";
        if (d.paused || this.controlled(id)) return "paused";
        return d.state === "device" ? d.readiness : d.state;
    }
    sync() {
        const assigned = new Set(
            Array.from(this.leases.values()).flatMap(l => (l.online ? l.devices : [])),
        );
        for (const d of this.devices.entries.values()) {
            if (d.connection) this.devices.setAssigned(d, assigned.has(d.id));
            d.paused = !!d.hardware && this.paused.has(d.hardware);
        }
        for (const lease of this.leases.values()) {
            if (Date.now() >= lease.expires) {
                this.revoke(lease.id);
                continue;
            }
            for (const stream of lease.streams.values()) {
                if (this.transport(lease, stream.device) !== stream.transport) stream.close();
            }
            if (!lease.online) continue;
            writeMessage(lease.control, {
                v: protocolVersion,
                state: lease.devices.length ? "approved" : "pending",
                devices: lease.devices.map(id => {
                    const transport = this.transport(lease, id);
                    const entry = this.devices.entries.get(id);
                    return {
                        id,
                        online: typeof transport === "number",
                        fastboot: typeof transport === "string",
                        status: this.status(id),
                        model: entry?.model.replace(/\p{Cc}/gu, "").slice(0, 80),
                        bootId: typeof transport === "number" ? entry?.bootId : undefined,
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
                        boot !== (typeof transport === "string") ||
                        prior.streams.size >= 64
                    ) {
                        socket.destroy();
                        return;
                    }
                    socket.setTimeout(0);
                    const session = new AbortController();
                    prior.streams.set(socket, {
                        device: key,
                        transport,
                        close() {
                            // Cancel pending USB discovery before the async socket close event.
                            session.abort();
                            socket.destroy();
                        },
                    });
                    socket.once("close", () => {
                        session.abort();
                        prior.streams.delete(socket);
                    });
                    const rules = prior.extensions[key];
                    if (typeof transport === "string") {
                        if (!this.devices.fastboot) return socket.destroy();
                        void this.devices.fastboot.serve(
                            socket,
                            transport,
                            session.signal,
                            rules?.fastboot,
                        );
                    } else {
                        bridge(
                            socket,
                            transport,
                            this.devices.port,
                            entry.features,
                            () => prior.fastboot.includes(key),
                            rules?.adb,
                            this.devices.contact(key),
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
                    extensions: prior?.extensions ?? {},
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
                    // EOT is only valid on the authenticated control socket of this lease.
                    if (this.leases.get(id) === lease && /^\n*\x04$/.test(chunk.toString()))
                        this.revoke(id);
                    else if (!/^\n+$/.test(chunk.toString())) socket.destroy();
                    else lastBeat = Date.now();
                });
                socket.once("close", () => {
                    clearInterval(check);
                    lease.online = false;
                    lease.expires = Math.min(lease.expires, Date.now() + 120000);
                    for (const stream of lease.streams.values()) stream.close();
                });
                socket.resume();
                this.sync();
            },
            true,
        );
    }
}
