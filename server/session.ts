import { validGroup } from "../shared/client.js";
import { createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import type { Socket } from "node:net";
import {
    adbAccepted,
    adbControl,
    legacyAdbControl,
    type AdbPickRow,
    adbPick,
    pickReply,
    matchesPick,
    moreTargets,
    noTarget,
    validOfflineDetails,
    type AdbOffline,
    type AdbTarget,
    type Hello,
    mixedControl,
    usbControl,
    usbChannel,
    usbWebChannel,
    fastbootPrefix,
    fingerprint,
    proof,
    protocolVersion,
    messages,
    writeMessage,
} from "../shared/wire.js";
import { validateExtensions } from "./extensions.js";
import { Access, sameMode } from "./access.js";
import type { Action, ClientView, DeviceView, Extensions, Grant } from "../shared/admin.js";
import { UsbWeb } from "./usb-web.js";
import { UsbExports } from "./usbip.js";
import { Devices } from "./devices.js";
import { validSerial } from "./profiles.js";
import { serveAdbService, sharedFeatures } from "./adb/smart.js";

interface Lease extends ClientView {
    leaseRevision: string;
    web?: UsbWeb;
    rowHints: boolean;
    pickRows?: AdbPickRow[];
    channels?: Map<string, { device: string; transport: number }>;
    control: Socket;
    streams: Map<Socket, { device: string; transport: number | string; close(): void }>;
    expires: number;
}
function usbIds(lease: Lease) {
    return lease.usb ? lease.devices : lease.usbDevices;
}
function authenticate(challenge: string, input: unknown) {
    const h = input as Hello;
    if (
        h?.v !== protocolVersion ||
        typeof h.key !== "string" ||
        typeof h.signature !== "string" ||
        (h.group !== undefined && !validGroup(h.group)) ||
        typeof h.name !== "string" ||
        !/^[-\w.]{1,64}$/.test(h.name) ||
        typeof h.device !== "string"
    )
        throw Error("Invalid header");
    const raw = Buffer.from(h.key, "base64");
    if (raw.length !== 44) throw Error("Invalid key");
    const key = createPublicKey({ key: raw, type: "spki", format: "der" });
    if (
        key.asymmetricKeyType !== "ed25519" ||
        !verify(null, proof(challenge, h), key, Buffer.from(h.signature, "base64"))
    )
        throw Error("Invalid identity");
    return {
        id: fingerprint(raw),
        name: h.name,
        device: h.device,
        group: h.group,
    };
}
export class Sessions {
    // Record IDs identify individual connections; a physical phone can have both USB and TCP.
    private readonly paused = new Set<string>();
    private leases = new Map<string, Lease>();
    private readonly access: Access;
    readonly usb: UsbExports;
    private readonly exclusive = new Map<string, string>();
    constructor(
        readonly devices: Devices,
        home: string,
        private readonly usbChanged?: () => void,
        automount?: typeof import("./automount.js").inhibitAutomount,
    ) {
        // A shared-only restart must still observe interrupted USB handoffs.
        this.usb = new UsbExports(
            devices,
            home,
            () => {
                this.sync();
                usbChanged?.();
            },
            automount,
        );
        this.access = new Access(devices, home);
        setInterval(() => this.sync(), 5000).unref();
    }
    get usbEnabled() {
        return Boolean(this.usbChanged);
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
                usb,
                usbDevices,
                persistent,
                approved,
                address,
                online,
                devices,
                fastboot,
                revision,
                leaseRevision,
                extensions,
            }) => ({
                id,
                name,
                group,
                ...(usb && { usb }),
                ...(usbDevices && { usbDevices }),
                persistent,
                approved,
                address,
                online,
                devices,
                fastboot,
                revision,
                leaseRevision,
                extensions,
            }),
        );
        for (const { id, name, group, usb, usbDevices } of this.access.listMembers()) {
            if (this.leases.has(id)) continue;
            const grant = this.access.grant(id)!;
            result.push({
                id,
                name,
                group,
                ...(usb && { usb }),
                ...(usbDevices && { usbDevices }),
                approved: true,
                persistent: true,
                saved: true,
                online: false,
                address: "",
                devices: grant.devices,
                fastboot: grant.fastboot,
                revision: grant.revision,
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
        const result = new Map<string, { occupants: string[]; exclusive?: string }>();
        const add = (grant: Grant, client?: string) => {
            for (const id of grant.devices) {
                const serial = this.devices.entries.get(id)?.hardware;
                if (!serial) continue;
                let row = result.get(serial);
                if (!row) {
                    row = { occupants: [], exclusive: this.owner(serial) };
                    result.set(serial, row);
                }
                if (client) row.occupants.push(client);
            }
        };
        for (const c of this.list()) add(c, c.id);
        for (const g of this.groups()) add(g);
        return result;
    }
    private hasPhone(ids: string[] | undefined, serial: string) {
        return ids?.some(key => this.devices.entries.get(key)?.hardware === serial);
    }
    private usbOwner(serial: string) {
        if (!this.usbChanged) return;
        for (const lease of this.leases.values()) {
            if (lease.online && this.hasPhone(usbIds(lease), serial)) return lease.id;
        }
    }
    private owner(serial: string) {
        return this.exclusive.get(serial) ?? this.usbOwner(serial);
    }
    usbBusy(id: string) {
        const serial = this.devices.entries.get(id)?.hardware;
        if (serial && !this.exclusive.has(serial) && this.usbOwner(serial)) return "exclusive";
        if (this.usb.blocksHost(id)) return "returning";
    }
    // Tracker visibility alone is not a completed handback. Preserve diagnostic
    // states such as detached/conflict, and never gate the USB owner's own retry.
    hostState({ id, state }: Pick<DeviceView, "id" | "state">) {
        if ((state === "device" || state === "fastboot") && this.usb.blocksHost(id))
            return "checking";
        return state;
    }
    private checkLease(id: string | undefined, revision: string) {
        const lease = id && this.leases.get(id);
        if (!lease || !revision || lease.leaseRevision !== revision || lease.expires <= Date.now())
            throw Error("客户端连接或临时权限已变化，请刷新后重新核对");
        return lease;
    }
    // A takeover also invalidates other clients' pending confirmations for the
    // same phone, including a release followed by a new lock for the same ID.
    private changeExclusive(serial: string, owner?: string) {
        if (owner) this.exclusive.set(serial, owner);
        else this.exclusive.delete(serial);
        for (const lease of this.leases.values()) {
            if (this.hasPhone(lease.devices, serial)) lease.leaseRevision = randomUUID();
        }
    }
    setExclusive(device: string, id: string | null, leaseRevision: string) {
        const serial = this.devices.entries.get(device)?.hardware;
        if (!serial) throw Error("设备身份未确认");
        if (id !== null && this.usbOwner(serial)) throw Error("请先移除 USB 独占分配");
        if (id !== null && this.usb.blocksHost(device)) throw Error("请先等待 USB 归还完成");
        // During the grace period the current holder may be offline. Release
        // only that exact holder, never a replacement or a USB assignment.
        const lease = this.checkLease(id === null ? this.exclusive.get(serial) : id, leaseRevision);
        if (id !== null && (!lease.online || !this.hasPhone(lease.devices, serial)))
            throw Error("请选择已获该手机权限的在线客户端");
        this.changeExclusive(serial, id ?? undefined);
        this.sync();
    }
    private blocked(lease: Lease, id: string) {
        const entry = this.devices.entries.get(id);
        const owner = entry?.hardware && this.owner(entry.hardware);
        return entry?.paused || (owner && owner !== lease.id);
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
            usbIds(lease)?.includes(id) ||
            !lease.online ||
            !lease.devices.includes(id) ||
            !entry ||
            this.blocked(lease, id)
        )
            return;
        const state = this.hostState(entry);
        if (state === "device") return entry.transport;
        if (
            this.devices.fastboot &&
            state === "fastboot" &&
            !entry.remote &&
            lease.fastboot.includes(id)
        )
            return entry.bootSerial;
    }
    setExtensions(client: string, device: string, rules: Extensions, leaseRevision: string) {
        const lease = this.checkLease(client, leaseRevision);
        if (!lease.online || usbIds(lease)?.includes(device) || !lease.devices.includes(device))
            throw Error("请先授权在线客户端使用此设备");
        const next = validateExtensions(rules);
        const old = lease.extensions[device];
        if (next.adb.length) lease.extensions[device] = next;
        else delete lease.extensions[device];
        // Only ADB streams carry the approved ADB service list.
        if (JSON.stringify(old?.adb ?? []) !== JSON.stringify(next.adb)) {
            lease.leaseRevision = randomUUID();
            for (const stream of lease.streams.values()) {
                if (stream.device === device && typeof stream.transport === "number")
                    stream.close();
            }
        }
        this.sync();
    }
    suspendFastboot(revoke: boolean) {
        if (revoke) this.access.disableFastboot();
        for (const lease of this.leases.values()) {
            if (revoke && lease.fastboot.length) {
                lease.fastboot = [];
                lease.leaseRevision = randomUUID();
                lease.revision = this.access.grant(lease.id)?.revision ?? randomUUID();
            }
        }
        this.sync();
    }
    private apply(lease: Lease, grant: Grant, usbDevices?: string[]) {
        lease.leaseRevision = randomUUID();
        lease.usbDevices = usbDevices;
        for (const key of Object.keys(lease.extensions)) {
            if (!grant.devices.includes(key) || usbDevices?.includes(key))
                delete lease.extensions[key];
        }
        lease.devices = grant.devices;
        lease.fastboot = grant.fastboot;
        lease.revision = this.access.grant(lease.id)?.revision ?? randomUUID();
        lease.approved = true;
        if (lease.online) lease.expires = Infinity;
    }
    assign(
        id: string,
        devices: string[],
        fastboot: string[] = [],
        usb?: boolean,
        usbDevices?: string[],
        revision?: string,
    ) {
        const lease = this.leases.get(id);
        const member = this.access.member(id);
        if (lease?.group || member?.group) throw Error("请通过权限组管理该客户端");
        const previous = lease ?? this.access.grant(id);
        const client = member ?? lease;
        if (!previous || !client || (!devices.length && !member)) throw Error("请选择客户端和设备");
        if (
            !sameMode(client, usb, usbDevices !== undefined) ||
            (usbDevices !== undefined && !Array.isArray(usbDevices))
        )
            throw Error("客户端类型已变化，请刷新后核对");
        // Legacy shared/USB callers predate revisions. Mixed assignments always
        // replace the complete snapshot and must never accept a blind write.
        const legacy = client.usbDevices === undefined && revision === undefined;
        if (!legacy && (!revision || revision !== previous.revision))
            throw Error("客户端分配已变更，请重新核对后提交");
        const switching = (key: string) =>
            client.usbDevices?.includes(key) !== usbDevices?.includes(key);
        const previousUsb = usb ? previous.devices : client.usbDevices;
        if (
            (usb ? devices : usbDevices)?.some(
                key =>
                    !previousUsb?.includes(key) &&
                    this.exclusive.has(this.devices.entries.get(key)?.hardware ?? ""),
            )
        )
            throw Error("请先解除临时独占");
        if (
            !lease?.online &&
            (!member ||
                devices.some(d => !previous.devices.includes(d) || switching(d)) ||
                fastboot.some(d => !previous.fastboot.includes(d)))
        )
            throw Error("离线时仅可缩减已有权限");
        const grant = this.access.validate(
            previous,
            devices,
            fastboot,
            key => !!(usb || client.usbDevices?.includes(key)) && !!this.usb.view(key),
            switching,
        );
        if (member || lease?.persistent)
            this.access.assign(id, lease?.name ?? member!.name, grant, usb, usbDevices);
        if (lease) this.apply(lease, grant, usbDevices);
        this.sync();
    }
    createGroup(name: string, devices: string[], fastboot: string[]) {
        this.access.createGroup(name, devices, fastboot);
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
            writeMessage(lease.control, {
                v: protocolVersion,
                state: "revoked",
                devices: [],
                ...(lease.usbDevices && { adb: [], usb: [], usbFeedback: true, usbDevices: [] }),
            });
            lease.control.end();
        }
    }
    private status(lease: Lease, id: string) {
        const d = this.devices.entries.get(id);
        if (!d) return "offline";
        if (this.blocked(lease, id)) return "paused";
        if (this.usbTarget(lease, id)) return "waiting";
        const state = this.hostState(d);
        return state === "device" ? d.readiness : state;
    }
    private usbTarget(lease: Lease | undefined, id: string) {
        if (
            !this.usbChanged ||
            !lease?.online ||
            !lease.approved ||
            !usbIds(lease)?.includes(id) ||
            this.blocked(lease, id)
        )
            return;
        return this.usb.target(lease.id, id, lease.fastboot.includes(id));
    }
    // Only the actual local USB record may acquire a return channel. A remote
    // alias, a grant without a mount, or a status label is never sufficient.
    usbWeb(id: string) {
        const route = this.usb.webRoute(id);
        if (!route || route.signal.aborted) return;
        const lease = this.leases.get(route.owner);
        if (!lease?.web || !lease.control.writable || this.usbTarget(lease, id)?.mode !== "adb")
            return;
        return { route, channel: lease.web };
    }
    private adbOffline(lease: Lease): AdbOffline[] | undefined {
        if (!lease.rowHints) return;
        if (!lease.online || !lease.approved || !this.devices.online) return [];
        return lease.devices.flatMap(id => {
            const d = this.devices.entries.get(id);
            const row = d?.adbRow;
            // refresh marks duplicate serial/alias, boot, USB and transport claims as
            // conflict. Its fallback "offline" alone proves neither presence nor state.
            if (
                !d ||
                d.remote ||
                !validSerial(d.hardware) ||
                d.hardware !== d.serial ||
                d.bootSerial !== undefined ||
                !row ||
                row.serial !== d.hardware ||
                row.shadow !== undefined ||
                !row.usb ||
                !Number.isSafeInteger(row.transport) ||
                row.transport <= 0 ||
                this.blocked(lease, id) ||
                this.usb.blocksHost(id)
            )
                return [];
            // A pinned USB row still counts while inspect awaits features for this
            // enumeration. Use only current annotations; never promote it to a route.
            const state = row.state;
            const offline =
                state === "offline" && d.state === "offline" && d.transport === undefined;
            const checking =
                state === "device" &&
                d.state === "checking" &&
                d.transport === row.transport &&
                d.inspection?.signal.aborted === false;
            if (!offline && !checking) return [];
            const details = this.devices.adbDetails(d.serial, row.transport, state);
            if (!validOfflineDetails(details) || !details.split(" ").includes(`usb:${row.usb}`))
                return [];
            return [{ id, serial: d.hardware, details }];
        });
    }
    private adbTargets(lease: Lease): AdbTarget[] | undefined {
        const channels = lease.channels;
        if (!channels) return;
        for (const [channel, target] of channels) {
            if (this.transport(lease, target.device) !== target.transport) channels.delete(channel);
        }
        return lease.devices.flatMap(id => {
            const transport = this.transport(lease, id);
            const entry = this.devices.entries.get(id);
            if (typeof transport !== "number" || !entry?.hardware) return [];
            let channel = [...channels].find(([, t]) => t.device === id)?.[0];
            if (!channel) {
                channel = `adb:${randomBytes(16).toString("hex")}`;
                channels.set(channel, { device: id, transport });
            }
            return [
                {
                    id,
                    serial: entry.hardware,
                    remote: entry.remote,
                    channel,
                    details: this.devices.adbDetails(entry.serial, transport),
                    features: sharedFeatures(entry.features),
                },
            ];
        });
    }
    sync() {
        for (const lease of this.leases.values())
            if (Date.now() >= lease.expires) this.disconnect(lease);
        for (const [serial, id] of this.exclusive) {
            const lease = this.leases.get(id);
            if (!lease || !this.hasPhone(lease.devices, serial)) this.changeExclusive(serial);
        }
        const assigned = new Set(
            Array.from(this.leases.values()).flatMap(l => (l.online ? l.devices : [])),
        );
        for (const d of this.devices.entries.values()) {
            if (d.connection) this.devices.setAssigned(d, assigned.has(d.id));
            d.paused = !!d.hardware && this.paused.has(d.hardware);
            // Cancel before publishing the USB assignment, including control
            // through a separate TCP transport for this same phone.
            if (d.web && this.usbBusy(d.id)) {
                d.web.cancel.abort(new Error("设备正在交接 USB，网页操作已停止"));
                d.web = undefined;
            }
        }
        this.usb.reconcile((owner, id) => !!this.usbTarget(this.leases.get(owner), id));
        // Close every displaced stream before publishing any new USB target.
        for (const lease of this.leases.values()) {
            for (const stream of lease.streams.values()) {
                if (this.transport(lease, stream.device) !== stream.transport) stream.close();
            }
        }
        for (const lease of this.leases.values()) {
            if (!lease.online) continue;
            const usb = usbIds(lease);
            const adb = this.adbTargets(lease);
            const adbOffline = this.adbOffline(lease);
            // The latest published view for just this lease, even if delivery is still in flight.
            if (lease.rowHints)
                lease.pickRows = [
                    ...(adb ?? []),
                    ...(adbOffline ?? []).map(({ details }) => ({ remote: false, details })),
                ];
            writeMessage(lease.control, {
                v: protocolVersion,
                state: lease.approved ? "approved" : "pending",
                adb,
                adbOffline,
                usbFeedback: usb ? true : undefined,
                usbClose: usb ? 1 : undefined,
                usbWeb: usb ? 1 : undefined,
                usb: usb?.flatMap(id => this.usbTarget(lease, id) ?? []),
                usbDevices: lease.usbDevices,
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
    accept(socket: Socket) {
        socket.on("error", () => socket.destroy());
        const timeout = setTimeout(() => socket.destroy(), 8000);
        socket.once("close", () => clearTimeout(timeout));
        const challenge = randomBytes(32).toString("hex");
        writeMessage(socket, { v: protocolVersion, challenge, adbControl });
        messages(
            socket,
            input => {
                const { id, name, group, device } = authenticate(challenge, input);
                clearTimeout(timeout);
                const prior = this.leases.get(id);
                const member = this.access.member(id);
                if (
                    (member && group !== member.group) ||
                    (prior && (prior.group !== group || prior.expires <= Date.now()))
                )
                    return socket.destroy();
                const usb = device === usbControl || undefined;
                const mixed = device === mixedControl;
                const withUsb = usb || mixed;
                const invited = usbWebChannel.exec(device);
                if (invited) {
                    const active = this.usbWeb(invited[1]);
                    if (!active || group || !prior?.online || active.channel !== prior.web)
                        return socket.destroy();
                    active.channel.accept(invited[1], invited[2], active.route, socket);
                    return;
                }
                if (device.startsWith("usb:") && !usb) {
                    const match = usbChannel.exec(device);
                    const target = match && this.usbTarget(prior, match[1]);
                    if (!target || group || target.mode !== match[2]) return socket.destroy();
                    this.usb.open(id, target, match[3], socket);
                    return;
                }
                const rowHints = device === adbControl;
                if (!withUsb && device !== legacyAdbControl && !rowHints) {
                    if (!prior?.online || prior.streams.size >= 64) return socket.destroy();
                    const boot = device.startsWith(fastbootPrefix);
                    const pick = prior.rowHints && adbPick.exec(device);
                    let selected = device;
                    let index = 0;
                    if (pick) {
                        const rows = prior.pickRows?.filter(row => matchesPick(row, pick[2])) ?? [];
                        if (rows.length > 1) return socket.end(pickReply(moreTargets));
                        // A stale list can shrink from AB to A. Only a previously visible,
                        // still-live channel can win; never substitute a new enumeration.
                        const channel = rows[0]?.channel;
                        if (!channel || (index = pick[1].split(",").indexOf(channel)) < 0)
                            return socket.end(pickReply(noTarget));
                        selected = channel;
                    }
                    const channel = prior.channels?.get(selected);
                    const key = boot ? device.slice(fastbootPrefix.length) : channel?.device;
                    if (!key) return socket.destroy();
                    const entry = this.devices.entries.get(key);
                    const transport = this.transport(prior, key);
                    if (
                        !entry ||
                        !transport ||
                        boot !== (typeof transport === "string") ||
                        (!boot && channel?.transport !== transport)
                    ) {
                        socket.destroy();
                        return;
                    }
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
                    if (typeof transport === "string") {
                        if (!this.devices.fastboot) return socket.destroy();
                        void this.devices.fastboot.serve(socket, transport, session.signal);
                    } else {
                        // The challenge authenticates the client, not the assignment. Only
                        // acknowledge selection after validating this live channel and quota.
                        socket.write(pick ? pickReply(adbAccepted, index) : adbAccepted);
                        serveAdbService(
                            socket,
                            transport,
                            this.devices.port,
                            entry.features,
                            () => !!this.devices.fastboot && prior.fastboot.includes(key),
                            prior.extensions[key]?.adb ?? [],
                            this.devices.contact(key),
                        );
                    }
                    return;
                }
                if (
                    (withUsb && (!this.usbEnabled || group)) ||
                    (member && !sameMode(member, usb, mixed)) ||
                    (prior && !sameMode(prior, usb, mixed))
                )
                    return socket.destroy();
                if (prior?.online || (!prior && this.leases.size >= 64)) {
                    socket.destroy();
                    return;
                }
                const grant = this.access.grant(id) ?? prior;
                const approved = !!member || !!prior?.approved;
                const lease: Lease = {
                    control: socket,
                    web: withUsb ? new UsbWeb(socket) : undefined,
                    rowHints,
                    channels: usb ? undefined : new Map(),
                    usb,
                    usbDevices: mixed ? (member?.usbDevices ?? prior?.usbDevices ?? []) : undefined,
                    id,
                    name,
                    group,
                    persistent: true,
                    approved,
                    address: socket.remoteAddress || "",
                    online: true,
                    devices: grant?.devices ?? [],
                    fastboot: grant?.fastboot ?? [],
                    revision: grant?.revision ?? randomUUID(),
                    leaseRevision: randomUUID(),
                    extensions: prior?.extensions ?? {},
                    streams: new Map(),
                    expires: approved ? Infinity : Date.now() + 300000,
                };
                this.leases.set(id, lease);
                // Expire a silent USB owner before its client starts reconnecting.
                // Only complete inbound heartbeats count, not our outbound updates.
                let lastBeat = Date.now();
                const check = setInterval(
                    () => {
                        if (Date.now() - lastBeat > (withUsb ? 15000 : 20000)) socket.destroy();
                    },
                    withUsb ? 1000 : 5000,
                );
                // A newline is a heartbeat; USB clients may include a bounded
                // status snapshot. TCP can split or coalesce either with the final EOT.
                let partial = "";
                socket.on("data", chunk => {
                    if (this.leases.get(id) !== lease) return socket.destroy();
                    const lines = (partial + chunk.toString()).split("\n");
                    partial = lines.pop()!;
                    for (const line of lines) {
                        if (line) {
                            if (!withUsb || line.length > 4096 || !this.usb.feedback(id, line))
                                return socket.destroy();
                        }
                        lastBeat = Date.now();
                    }
                    if (partial === "\x04") {
                        this.disconnect(lease);
                        this.sync();
                    } else if (partial && (!withUsb || partial.length > 4096)) socket.destroy();
                });
                socket.once("close", () => {
                    clearInterval(check);
                    lease.online = false;
                    lease.leaseRevision = randomUUID();
                    lease.expires = Math.min(lease.expires, Date.now() + 120000);
                    for (const stream of lease.streams.values()) stream.close();
                    if (withUsb) {
                        this.sync();
                        this.usbChanged?.();
                    }
                });
                socket.resume();
                this.sync();
                if (withUsb) this.usbChanged?.();
            },
            true,
        );
    }
}
