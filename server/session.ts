import { validGroup } from "../shared/client.js";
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
import { Access } from "./access.js";
import type { Action, ClientView, Extensions, Grant } from "../shared/admin.js";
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
        (h.persistent !== undefined && h.persistent !== true) ||
        (h.group !== undefined && (!h.persistent || !validGroup(h.group))) ||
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
        !verify(
            null,
            proof(socket, h.name, h.device, h.group, h.persistent),
            key,
            Buffer.from(h.signature, "base64"),
        )
    )
        throw Error("Invalid identity");
    return {
        id: fingerprint(raw),
        name: h.name,
        device: h.device,
        group: h.group,
        persistent: !!h.persistent,
    };
}
export class Sessions {
    // Record IDs identify individual connections; a physical phone can have both USB and TCP.
    private readonly controlling = new Set<string>();
    private readonly paused = new Set<string>();
    private leases = new Map<string, Lease>();
    private readonly access: Access;
    private readonly exclusive = new Map<string, string>();
    constructor(
        readonly devices: Devices,
        home: string,
    ) {
        this.access = new Access(devices, home);
        setInterval(() => this.sync(), 5000).unref();
    }
    groups() {
        return this.access.listGroups();
    }
    list(): ClientView[] {
        const result: ClientView[] = Array.from(
            this.leases.values(),
            ({
                id,
                name,
                group,
                persistent,
                approved,
                address,
                online,
                devices,
                fastboot,
                extensions,
            }) => ({
                id,
                name,
                group,
                persistent,
                approved,
                address,
                online,
                devices,
                fastboot,
                extensions,
            }),
        );
        for (const { id, name, group } of this.access.listMembers()) {
            if (this.leases.has(id)) continue;
            const grant = this.access.grant(id)!;
            result.push({
                id,
                name,
                group,
                approved: true,
                persistent: true,
                saved: true,
                online: false,
                address: "",
                devices: grant.devices,
                fastboot: grant.fastboot,
                extensions: {},
            });
        }
        return result;
    }
    assigned(device: string) {
        return (
            this.groups().some(g => g.devices.includes(device)) ||
            this.list().some(c => c.devices.includes(device))
        );
    }
    // Index by physical identity, including grants for disconnected clients and empty groups.
    allocations() {
        const result = new Map<
            string,
            { occupants: string[]; groups: string[]; exclusive?: string }
        >();
        const add = (grant: Grant, field: "occupants" | "groups", value: string) => {
            for (const id of grant.devices) {
                const serial = this.devices.entries.get(id)?.hardware;
                if (!serial) continue;
                let row = result.get(serial);
                if (!row) {
                    row = { occupants: [], groups: [], exclusive: this.exclusive.get(serial) };
                    result.set(serial, row);
                }
                row[field].push(value);
            }
        };
        for (const c of this.list()) add(c, "occupants", c.id);
        for (const g of this.groups()) add(g, "groups", g.name);
        return result;
    }
    private hasPhone(lease: Lease, serial: string) {
        return lease.devices.some(key => this.devices.entries.get(key)?.hardware === serial);
    }
    setExclusive(device: string, id: string | null) {
        const serial = this.devices.entries.get(device)?.hardware;
        if (!serial) throw Error("设备身份未确认");
        if (id === null) this.exclusive.delete(serial);
        else {
            const lease = this.leases.get(id);
            if (!lease?.online || !this.hasPhone(lease, serial))
                throw Error("请选择已获该手机权限的在线客户端");
            this.exclusive.set(serial, id);
        }
        this.sync();
    }
    private blocked(lease: Lease, id: string) {
        const entry = this.devices.entries.get(id);
        const owner = entry?.hardware && this.exclusive.get(entry.hardware);
        return entry?.paused || this.controlled(id) || (owner && owner !== lease.id);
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
        if (!lease.online || !lease.devices.includes(id) || !entry || this.blocked(lease, id))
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
    suspendFastboot(revoke: boolean) {
        if (revoke) this.access.disableFastboot();
        for (const lease of this.leases.values()) {
            if (revoke) lease.fastboot = [];
            for (const key of Object.keys(lease.extensions)) clearBootExtensions(lease, key);
        }
        this.sync();
    }
    private apply(lease: Lease, grant: Grant) {
        for (const key of Object.keys(lease.extensions)) {
            if (!grant.devices.includes(key)) delete lease.extensions[key];
            else if (!grant.fastboot.includes(key)) clearBootExtensions(lease, key);
        }
        lease.devices = grant.devices;
        lease.fastboot = grant.fastboot;
        lease.approved = true;
        if (lease.online) lease.expires = Infinity;
    }
    assign(id: string, devices: string[], fastboot: string[] = []) {
        const lease = this.leases.get(id);
        const member = this.access.member(id);
        if (lease?.group || member?.group) throw Error("请通过权限组管理该客户端");
        const previous = lease ?? this.access.grant(id);
        if (!previous || !devices.length) throw Error("请选择客户端和设备");
        if (
            !lease?.online &&
            (!member ||
                devices.some(d => !previous.devices.includes(d)) ||
                fastboot.some(d => !previous.fastboot.includes(d)))
        )
            throw Error("离线时仅可缩减已有权限");
        const grant = this.access.validate(previous, devices, fastboot);
        if (member || lease?.persistent) this.access.assign(id, lease?.name ?? member!.name, grant);
        if (lease) this.apply(lease, grant);
        this.sync();
    }
    changeGroup(action: Extract<Action, { op: "join" | "group" | "deleteGroup" }>) {
        if (action.op === "join") {
            const lease = this.leases.get(action.client);
            if (
                !lease?.online ||
                !lease.persistent ||
                lease.approved ||
                lease.group !== action.group
            )
                throw Error("请核对申请的权限组和在线身份");
            this.access.change(action, lease.name);
            this.apply(lease, this.access.grant(lease.id)!);
        } else {
            this.access.change(action);
            for (const lease of this.leases.values()) {
                if (!lease.approved || lease.group !== action.group) continue;
                if (action.op === "deleteGroup") this.disconnect(lease);
                else this.apply(lease, this.access.grant(lease.id)!);
            }
        }
        this.sync();
    }
    revoke(id: string) {
        this.access.revoke(id);
        const lease = this.leases.get(id);
        if (lease) this.disconnect(lease);
        this.sync();
    }
    // Expiry or graceful shutdown ends a connection, never the saved approval.
    private disconnect(lease: Lease) {
        this.leases.delete(lease.id);
        for (const stream of lease.streams.values()) stream.close();
        if (lease.online) {
            writeMessage(lease.control, { v: protocolVersion, state: "revoked", devices: [] });
            lease.control.end();
        }
    }
    private status(lease: Lease, id: string) {
        const d = this.devices.entries.get(id);
        if (!d) return "offline";
        if (this.blocked(lease, id)) return "paused";
        return d.state === "device" ? d.readiness : d.state;
    }
    sync() {
        for (const lease of this.leases.values())
            if (Date.now() >= lease.expires) this.disconnect(lease);
        for (const [serial, id] of this.exclusive) {
            const lease = this.leases.get(id);
            if (!lease || !this.hasPhone(lease, serial)) this.exclusive.delete(serial);
        }
        const assigned = new Set(
            Array.from(this.leases.values()).flatMap(l => (l.online ? l.devices : [])),
        );
        for (const d of this.devices.entries.values()) {
            if (d.connection) this.devices.setAssigned(d, assigned.has(d.id));
            d.paused = !!d.hardware && this.paused.has(d.hardware);
        }
        for (const lease of this.leases.values()) {
            for (const stream of lease.streams.values()) {
                if (this.transport(lease, stream.device) !== stream.transport) stream.close();
            }
            if (!lease.online) continue;
            writeMessage(lease.control, {
                v: protocolVersion,
                state: lease.approved ? "approved" : "pending",
                devices: lease.devices.map(id => {
                    const transport = this.transport(lease, id);
                    const entry = this.devices.entries.get(id);
                    return {
                        id,
                        online: typeof transport === "number",
                        fastboot: typeof transport === "string",
                        status: this.status(lease, id),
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
                const { id, name, group, persistent, device } = authenticate(socket, input);
                const prior = this.leases.get(id);
                const member = this.access.member(id);
                if (
                    (member && (!persistent || group !== member.group)) ||
                    (prior &&
                        (prior.persistent !== persistent ||
                            prior.group !== group ||
                            prior.expires <= Date.now()))
                )
                    return socket.destroy();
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
                            () => !!this.devices.fastboot && prior.fastboot.includes(key),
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
                const grant = this.access.grant(id) ?? prior;
                const approved = !!member || !!prior?.approved;
                const lease: Lease = {
                    control: socket,
                    id,
                    name,
                    group,
                    persistent,
                    approved,
                    address: socket.remoteAddress || "",
                    online: true,
                    devices: grant?.devices ?? [],
                    fastboot: grant?.fastboot ?? [],
                    extensions: prior?.extensions ?? {},
                    streams: new Map(),
                    expires: approved ? Infinity : Date.now() + 300000,
                };
                this.leases.set(id, lease);
                socket.setTimeout(20000);
                let lastBeat = Date.now();
                const check = setInterval(() => {
                    if (Date.now() - lastBeat > 20000) socket.destroy();
                }, 5000);
                socket.on("data", chunk => {
                    // EOT is only valid on the authenticated control socket of this lease.
                    if (this.leases.get(id) === lease && /^\n*\x04$/.test(chunk.toString())) {
                        this.disconnect(lease);
                        this.sync();
                    } else if (!/^\n+$/.test(chunk.toString())) socket.destroy();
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
