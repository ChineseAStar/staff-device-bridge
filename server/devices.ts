import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { adbList, AdbListTimeout } from "./adb/list.js";
import { adb } from "../shared/adb.js";
import type { ConnectionInfo, ConnectionPolicy, DeviceView, ModeSerials } from "../shared/admin.js";
import { Profiles, validSerial } from "./profiles.js";
import { Remotes } from "./remotes.js";
import { usbEnumeration } from "./adb/usb.js";
import { validOfflineDetails } from "../shared/wire.js";
import { heartbeat, probe, selfCheck, usbSerial } from "../shared/adb-checks.js";
import { Fastboot } from "./fastboot.js";

interface Entry extends Omit<DeviceView, "occupants"> {
    transport?: number;
    bootId?: string;
    inspection?: AbortController;
    web?: { generation: string; signal: AbortSignal; cancel: AbortController };
    adbSeen?: boolean;
    adbRow?: AdbRow;
    handoff?: AdbRow & {
        invalidate(): void;
        attaching(): boolean;
        gap?: boolean;
        opaque?: boolean;
        phase: "detaching" | "leaving" | "detached" | "returning";
    };
    handback?: { row: AdbRow; returning: boolean; cancel: AbortController };
    enumeration?: string;
    features: string;
    hardware?: string;
    retry: number;
    retryCount?: number;
    assigned?: boolean;
    nextProbe?: number;
    nextPing?: number;
    pending?: AbortSignal;
    seenOnline?: boolean;
    spread: number;
}

interface AdbRow {
    serial: string;
    state: string;
    transport: number;
    usb?: string;
    model?: string;
    shadow?: number;
}

// parseDeviceList filters out detached, authorizing and other nonstandard
// states. They still occupy a serial (including mode aliases) and a transport.
function adbRows(text: string) {
    const rows: AdbRow[] = [];
    const claims = new Map<string, AdbRow>();
    const paths = new Map<string, AdbRow[]>();
    const strict = new Set<AdbRow>();
    for (const line of text.split("\n")) {
        const columns = line.trim().split(/\s+/);
        const [serial, state, ...fields] = columns;
        if (!serial) continue;
        const ids = fields.filter(f => f.startsWith("transport_id:"));
        const transport =
            ids.length === 1 && /^transport_id:[1-9]\d*$/.test(ids[0])
                ? Number(ids[0].slice(13))
                : 0;
        const model = fields.find(f => f.startsWith("model:"))?.slice(6);
        const sources = fields.filter(f => f.startsWith("usb:"));
        const usb = sources[0]?.slice(4);
        const row = { serial, state, transport, model, usb };
        // Count every claim, including detached and malformed lines. A row with
        // multiple fields still conflicts with other users of *each* value.
        if (sources.length > 1) row.transport = 0;
        if (
            sources.length === 1 &&
            ids.length === 1 &&
            validOfflineDetails(fields.filter(f => f !== ids[0]).join(" "))
        )
            strict.add(row);
        for (const field of columns) {
            if (field.startsWith("usb:")) {
                const list = paths.get(field) ?? [];
                list.push(row);
                paths.set(field, list);
            }
            if (!field.startsWith("transport_id:")) continue;
            const key = field.replace(/^transport_id:0+(?=\d)/, "transport_id:");
            const prior = claims.get(key);
            if (prior) prior.transport = row.transport = 0;
            else claims.set(key, row);
        }
        rows.push(row);
    }
    for (const group of paths.values()) {
        if (group.length === 1) continue;
        const [a, b] = group;
        if (
            process.platform === "linux" &&
            group.length === 2 &&
            a.serial === b.serial &&
            group.every(
                r => strict.has(r) && Number.isSafeInteger(r.transport) && r.transport > 0,
            ) &&
            group.some(r => r.state === "detached")
        ) {
            a.shadow = b.transport;
            b.shadow = a.transport;
        } else {
            for (const r of group) r.transport = 0;
        }
    }
    return { rows, claims, paths };
}

const ackRecheckDelays = [0, 3000, 5000, 15000];
const handoffStates = new Set(["device", "offline", "detached", "authorizing", "connecting"]);

// Never pick a detached transport. Only a live handoff can recognize its own
// transition to two detached rows, using the two IDs pinned before detach.
function pairedRow(rows: AdbRow[], handoff?: AdbRow) {
    if (rows.length !== 2) return;
    const active = rows.find(r =>
        handoff ? r.transport === handoff.transport : r.state === "device",
    );
    if (!active?.shadow || !rows.some(r => r.transport === active.shadow && r.state === "detached"))
        return;
    if (
        handoff &&
        (handoff.serial !== active.serial ||
            handoff.shadow !== active.shadow ||
            handoff.usb !== active.usb ||
            !handoffStates.has(active.state))
    )
        return;
    return active;
}

// A post-return query may advance only the same tracker observation.
function originalRow(rows: AdbRow[], original: AdbRow) {
    if (original.shadow) return pairedRow(rows, original);
    const [row] = rows;
    if (
        rows.length === 1 &&
        row.serial === original.serial &&
        row.transport === original.transport &&
        row.usb === original.usb
    )
        return row;
}

function probeDelay(state: Entry["readiness"]) {
    if (state === "ready") return 60000;
    if (state === "unconfirmed" || state === "locked") return 15000;
    return 3000;
}

export class Devices {
    readonly profiles: Profiles;
    private readonly remotes: Remotes;
    private checking = new Set<string>();
    private connecting = new Set<string>();
    private maintaining = 0;
    private identifying = 0;
    readonly entries = new Map<string, Entry>();
    online = false;
    fastboot?: Fastboot;
    private tracking?: AbortController;
    private latestList = "";
    // Only siblings pinned by an actual USB handoff, never ordinary shared
    // transports. Numbers have no meaning across an ADB tracker disconnect.
    private excluded?: Set<number>;
    private bootDevices = new Map<string, number>();
    constructor(
        readonly port: number,
        private readonly changed: () => void,
        private readonly home: string,
        readonly managedAdb = false,
    ) {
        this.profiles = new Profiles(home);
        this.remotes = new Remotes(home);
        // Restore address, identity pin and policy. Statistics and leases stay process-local.
        for (const [address, { hardware }] of this.remotes.entries()) {
            if (managedAdb) throw Error("受管 ADB 配置不支持远程登记");
            this.register(address, true).hardware = hardware ?? undefined;
        }
        setInterval(() => {
            this.retry();
            this.maintain();
        }, 500).unref();
    }
    configure(adbAvailable: boolean, fastbootPath: string) {
        if (adbAvailable && !this.tracking) {
            this.tracking = new AbortController();
            void this.watch(this.tracking.signal);
        } else if (!adbAvailable && this.tracking) {
            this.tracking.abort();
            this.tracking = undefined;
            this.online = false;
            this.refresh("");
        }
        if (fastbootPath === (this.fastboot?.binary ?? "")) return;
        this.fastboot?.stop();
        this.fastboot = fastbootPath
            ? new Fastboot(fastbootPath, this.home, this.profiles)
            : undefined;
        if (this.bootDevices.size) {
            // Drop stale transports (and their data streams) before the next enumeration.
            this.bootDevices.clear();
            this.refresh();
        }
        if (this.fastboot) void this.watchFastboot(this.fastboot);
    }
    list(): Omit<DeviceView, "occupants">[] {
        return Array.from(
            this.entries.values(),
            ({
                id,
                serial,
                model,
                remote,
                state,
                paused,
                android,
                battery,
                hardware,
                assigned,
                nextProbe,
                bootSerial,
                enumeration,
                readiness,
                connection,
                report,
            }) => ({
                alias: hardware && this.profiles.get(hardware)?.alias,
                note: hardware && this.profiles.get(hardware)?.note,
                modes: remote ? undefined : this.profiles.get(serial)?.modes,
                detachedSibling: state === "device" && enumeration ? true : undefined,
                bootSerial,
                readiness:
                    connection && !assigned && nextProbe && nextProbe <= Date.now()
                        ? undefined
                        : readiness,
                connection,
                report,
                id,
                serial,
                model,
                remote,
                state,
                paused,
                android,
                battery,
            }),
        );
    }
    private register(serial: string, remote: boolean, savedId?: string) {
        const item: Entry = {
            id: (!remote && this.profiles.get(serial)?.id) || savedId || randomUUID(),
            remote,
            connection: remote ? { ...this.remotes.policy(serial), reconnects: 0 } : undefined,
            serial,
            state: "offline",
            features: "",
            model: "",
            paused: false,
            retry: 0,
            spread: 0.9 + Math.random() * 0.1,
        };
        this.entries.set(item.id, item);
        return item;
    }
    // Resolve a stored grant only to its original, pinned connection. A USB phone
    // may not yet be enumerated when the service starts. TCP must still be registered.
    restore(serial: string, hardware: string, savedId?: string) {
        if (
            !validSerial(hardware) ||
            typeof serial !== "string" ||
            this.profiles.primary(hardware) !== hardware
        )
            throw Error("授权中的设备标识无效");
        if (
            savedId !== undefined &&
            (serial !== hardware || !this.profiles.acceptsId(serial, savedId))
        )
            throw Error("USB 授权的设备编号无效");
        let entry = [...this.entries.values()].find(d => d.serial === serial);
        if (!entry && serial === hardware) {
            if (savedId && this.entries.has(savedId)) throw Error("USB 授权的设备编号重复");
            entry = this.register(serial, false, savedId);
            entry.hardware = hardware;
        }
        if (!entry || entry.hardware !== hardware || (savedId && savedId !== entry.id))
            throw Error("授权与原设备身份不符，请检查远程登记和档案");
        return entry.id;
    }
    addRemote(address: string) {
        // Reject before persisting a registration the managed launcher cannot load.
        if (this.managedAdb) throw Error("受管 ADB 配置不支持远程登记");
        this.register(this.remotes.add(address), true);
        // An already connected TCP transport may not trigger another track-devices event.
        this.refresh();
    }
    configureConnections(ids: string[], patch: Partial<ConnectionPolicy>) {
        if (
            !Array.isArray(ids) ||
            !ids.length ||
            ids.length > 2048 ||
            new Set(ids).size !== ids.length
        )
            throw Error("请选择 1 至 2048 台远程设备");
        const entries = ids.map(id => {
            const entry = this.entries.get(id);
            if (!entry?.connection) throw Error("仅可设置已登记的远程设备");
            return { entry, info: entry.connection };
        });
        this.remotes.configure(
            entries.map(({ entry }) => entry.serial),
            patch,
        );
        for (const { entry, info } of entries) {
            if (patch.autoReconnect && !info.autoReconnect) {
                entry.retry = 0;
                entry.retryCount = 0;
            }
            Object.assign(info, this.remotes.policy(entry.serial));
            entry.nextPing = 0;
        }
        this.retry();
    }
    private retry() {
        if (!this.online || this.connecting.size >= 8) return;
        const now = Date.now();
        // Serve the oldest deadlines first, so unreachable endpoints cannot starve new ones.
        const due = Array.from(this.entries.values()).filter(
            entry =>
                entry.connection?.autoReconnect &&
                entry.state === "offline" &&
                entry.retry <= now &&
                !this.connecting.has(entry.serial),
        );
        for (const entry of due
            .sort((a, b) => a.retry - b.retry)
            .slice(0, 8 - this.connecting.size)) {
            const attempts = entry.retryCount ?? 0;
            entry.retry =
                Date.now() + Math.min(15000 * 2 ** attempts, 120000) + Math.random() * 2000;
            entry.retryCount = Math.min(attempts + 1, 3);
            this.connecting.add(entry.serial);
            void adb(this.port, "connect", entry.serial)
                .catch(() => {})
                .finally(() => this.connecting.delete(entry.serial));
        }
    }
    // A newly assigned remote must not report a cached idle snapshot as test-ready.
    setAssigned(entry: Entry, assigned: boolean) {
        if (!entry.connection || !!entry.assigned === assigned) return;
        entry.assigned = assigned;
        if (assigned && entry.state === "device") {
            entry.readiness = "waiting";
            entry.bootId = undefined;
            entry.nextProbe = 0;
        }
    }
    // A USB reservation ends web access before export. The actual handoff
    // also stops the old host inspection; return always needs a fresh one.
    webSession(id: string) {
        const entry = this.entries.get(id);
        if (!entry?.inspection || entry.inspection.signal.aborted) throw Error("设备尚未连接");
        if (!entry.web) {
            const cancel = new AbortController();
            entry.web = {
                generation: randomUUID(),
                signal: AbortSignal.any([entry.inspection.signal, cancel.signal]),
                cancel,
            };
        }
        return entry.web;
    }
    webSignal(id: string) {
        return this.webSession(id).signal;
    }
    contact(id: string) {
        const entry = this.entries.get(id);
        const info = entry?.connection;
        const signal = entry?.inspection?.signal;
        if (!info || !signal) return;
        return () => {
            if (!signal.aborted) this.touch(info);
        };
    }
    private touch(info: ConnectionInfo) {
        info.lastContact = Date.now();
        info.failed = false;
    }
    private maintain() {
        const now = Date.now();
        for (const entry of this.entries.values()) {
            if (entry.remote && entry.state === "checking" && entry.transport && !entry.inspection)
                this.identify(entry, entry.transport);
            if (this.maintaining >= 16) continue;
            const info = entry.connection;
            if (!info || entry.state !== "device" || entry.pending || this.checking.has(entry.id))
                continue;
            const readyDue =
                entry.nextProbe === 0 ||
                (entry.assigned === true && (entry.nextProbe ?? Infinity) <= now);
            // Spread heartbeats by up to 10% of the interval, never delay them by jitter.
            const idle = now - (info.lastContact ?? 0);
            if (
                readyDue ||
                (info.keepAlive &&
                    now >= (entry.nextPing ?? 0) &&
                    idle >= info.interval * 1000 * entry.spread)
            )
                void this.testRemote(entry, readyDue);
        }
    }
    async ping(id: string) {
        const entry = this.entries.get(id);
        if (!entry?.connection || entry.state !== "device" || !entry.transport)
            throw Error("仅可检测在线且身份已确认的远程设备");
        if (entry.pending || this.checking.has(id) || this.maintaining >= 16)
            throw Error("设备检测中，请稍后重试");
        if (!(await this.testRemote(entry, false, this.webSignal(id))))
            throw Error("保活请求未收到有效响应");
    }
    private async testRemote(entry: Entry, full: boolean, signal = entry.inspection?.signal) {
        const info = entry.connection;
        if (!info || !signal || !entry.transport) return false;
        entry.pending = signal;
        this.maintaining++;
        const start = performance.now();
        try {
            const result = full ? await probe(this.port, entry.transport, signal) : undefined;
            const ok = result
                ? result.readiness !== "waiting"
                : await heartbeat(this.port, entry.transport, signal);
            if (signal.aborted) return false;
            info.latency = Math.round(performance.now() - start);
            info.failed = !ok;
            if (ok) this.touch(info);
            entry.nextPing = ok ? 0 : Date.now() + 15000;
            if (result) {
                entry.nextProbe = Date.now() + probeDelay(result.readiness);
                this.acceptReadiness(entry, result);
            }
            return ok;
        } catch {
            if (!signal.aborted) {
                info.failed = true;
                entry.nextPing = Date.now() + 15000;
                if (full) {
                    entry.nextProbe = entry.nextPing;
                    this.acceptReadiness(entry, { readiness: "waiting", bootId: undefined });
                }
            }
            return false;
        } finally {
            if (entry.pending === signal) entry.pending = undefined;
            this.maintaining--;
        }
    }
    forget(id: string) {
        const d = this.entries.get(id);
        if (!d?.remote) throw Error("仅可移除远程地址");
        this.remotes.forget(d.serial);
        d.inspection?.abort();
        this.entries.delete(id);
    }
    bind(id: string, serial: string, modes: ModeSerials | null, occupied: (id: string) => boolean) {
        const entry = this.entries.get(id);
        if (
            !entry ||
            entry.remote ||
            entry.serial !== serial ||
            !validSerial(serial) ||
            entry.hardware !== serial ||
            entry.state !== "device"
        )
            throw Error("请在原手机的 USB ADB 在线时核对并登记");
        const related = new Set([serial]);
        let validated: ModeSerials | null = null;
        if (modes !== null) {
            if (typeof modes?.bootloader !== "string" || typeof modes.fastbootd !== "string")
                throw Error("缺少引导模式序列号");
            validated = {
                bootloader: modes.bootloader.trim() || serial,
                fastbootd: modes.fastbootd.trim() || serial,
            };
            related.add(validated.bootloader);
            related.add(validated.fastbootd);
        }
        for (const value of Object.values(this.profiles.get(serial)?.modes ?? {}))
            related.add(value);
        const stale: string[] = [];
        for (const d of this.entries.values()) {
            if (!related.has(d.serial) && (!d.hardware || !related.has(d.hardware))) continue;
            if (occupied(d.id)) throw Error("请先撤销关联设备的授权或控制");
            if (d.id !== id) {
                if (d.remote || d.adbSeen || d.state !== "offline")
                    throw Error("序列号与其他设备冲突");
                stale.push(d.id);
            }
        }
        this.profiles.bind(serial, id, validated);
        for (const old of stale) this.entries.delete(old);
        // The old proof did not cover the newly registered aliases.
        this.refresh(undefined, entry.adbRow?.shadow ? id : undefined);
    }
    // Preserve only the original device annotations, never a raw host list or its
    // transport IDs. The client numbers transports in its own namespace.
    adbDetails(serial: string, transport: number, expected: "device" | "offline" = "device") {
        for (const line of this.latestList.split("\n")) {
            const [name, state, ...fields] = line.trim().split(/\s+/);
            if (
                name !== serial ||
                state !== expected ||
                !fields.includes(`transport_id:${transport}`)
            )
                continue;
            return fields
                .filter(s => /^(usb|product|model|device):[\w.:/-]{1,96}$/.test(s))
                .slice(0, 4)
                .join(" ");
        }
        return "";
    }
    beginHandoff(id: string, invalidate: () => void, attaching: () => boolean) {
        const entry = this.entries.get(id)!;
        const row = entry.adbRow!;
        entry.inspection?.abort();
        entry.handback?.cancel.abort();
        entry.handoff = { ...row, invalidate, attaching, phase: "detaching" };
        if (row.shadow) (this.excluded ??= new Set()).add(row.shadow);
    }
    // The tracker may coalesce detach/attach, or see a new transport before the
    // helper finishes. Neither one's earlier probe can confirm a later handback.
    recheckUsb(id: string, recheckList?: "once" | "acknowledged", proto = false) {
        const entry = this.entries.get(id);
        if (!entry) return;
        const handoff = entry.handoff;
        // While handoff is set, adbRow is the original T even when D comes first.
        const row = entry.adbRow;
        entry.handback?.cancel.abort();
        entry.handoff = undefined;
        if (handoff || entry.state === "device") this.refresh(undefined, id);
        if (
            recheckList &&
            handoff &&
            !handoff.gap &&
            (!handoff.opaque || proto) &&
            row &&
            row.state !== "device" &&
            row.serial === handoff.serial &&
            row.transport === handoff.transport &&
            row.usb === handoff.usb &&
            row.shadow === handoff.shadow &&
            this.online
        ) {
            void this.recheckReturn(
                entry,
                row,
                handoff.phase === "returning",
                recheckList === "acknowledged" ? ackRecheckDelays : [0],
            );
        }
    }
    // ADB may not finish the handshake until after the first list read. Only
    // an acknowledged, unresolved return gets a bounded set of later reads.
    private async recheckReturn(entry: Entry, row: AdbRow, returning: boolean, waits: number[]) {
        const cancel = new AbortController();
        const { signal } = cancel;
        const check = { row, returning, cancel };
        entry.handback = check;
        const current = () =>
            !signal.aborted &&
            this.online &&
            !entry.handoff &&
            this.entries.get(entry.id) === entry;
        try {
            for (const wait of waits) {
                if (wait) await delay(wait, undefined, { signal, ref: false }).catch(() => {});
                if (!current()) return;
                const before = check.row;
                const wasReturning = check.returning;
                let text: string;
                try {
                    text = await adbList(this.port, signal);
                } catch (error) {
                    if (current() && error instanceof AdbListTimeout) continue;
                    return;
                }
                if (!current()) return;
                const rows = adbRows(text).rows.filter(
                    r => this.profiles.primary(r.serial) === entry.serial,
                );
                const result = originalRow(rows, row);
                if (!result) return;
                // A stale opaque row from the verified single-row handoff is
                // inconclusive, not evidence of detachment. Only the existing
                // ACK budget can fund another read, never an attach.
                if (result.state === "unknown" && before.state === "unknown" && !wasReturning)
                    continue;
                if (!handoffStates.has(result.state)) return;
                if (result.state === "detached" && wasReturning) return;
                // Discard a stale response across a tracker transition. An old
                // detached snapshot must not cancel a newer authorizing frame.
                if (check.row !== before) continue;
                if (result.state !== "detached") check.returning = true;
                if (result.state !== "device") continue;
                const ours = (line: string) => line.trim().split(/\s+/, 1)[0] === entry.serial;
                const other = this.latestList.split("\n").filter(line => !ours(line));
                this.latestList = other.concat(text.split("\n").filter(ours)).join("\n");
                this.refresh();
                return;
            }
        } finally {
            if (entry.handback === check) entry.handback = undefined;
        }
    }
    // Recomputing cached rows (Fastboot, one phone's list merge, etc.) is
    // not a fresh tracker event for any other phone.
    private refresh(snapshot?: string, recheck?: string) {
        if (snapshot !== undefined) this.latestList = snapshot;
        if (!this.online) this.excluded = undefined;
        const { rows, claims, paths } = adbRows(this.latestList);
        // A different serial can't borrow a transport or USB path from an
        // unfinished export, even if its original row is missing this frame.
        for (const { handoff } of this.entries.values()) {
            if (!handoff) continue;
            const owner = claims.get(`transport_id:${handoff.transport}`);
            if (owner && owner.serial !== handoff.serial) owner.transport = 0;
            for (const other of paths.get(`usb:${handoff.usb}`) ?? []) {
                if (other.serial !== handoff.serial) other.transport = 0;
            }
        }
        const known = new Set(Array.from(this.entries.values(), d => d.serial));
        const primary = (serial: string) => this.profiles.primary(serial);
        const byDevice = new Map<string, typeof rows>();
        for (const row of rows) {
            // A prior sibling must not become selectable via a single row,
            // a role swap, or a different serial after the helper exits.
            if (row.state !== "detached" && this.excluded?.has(row.transport)) row.transport = 0;
            const key = primary(row.serial);
            const group = byDevice.get(key);
            if (group) group.push(row);
            else byDevice.set(key, [row]);
        }
        const boots = new Map<string, string[]>();
        for (const [serial, count] of this.bootDevices) {
            const root = primary(serial);
            const found = boots.get(root) ?? [];
            for (let i = 0; i < count; i++) found.push(serial);
            boots.set(root, found);
        }
        for (const serial of [...byDevice.keys(), ...boots.keys()]) {
            if (validSerial(serial) && !known.has(serial)) {
                this.register(serial, false);
                known.add(serial);
            }
        }
        for (const entry of this.entries.values()) {
            const matches = byDevice.get(entry.serial) ?? [];
            const handoff = entry.handoff;
            const pair = !entry.remote && pairedRow(matches, handoff);
            const row = pair || matches[0];
            const previous = entry.adbRow;
            entry.adbRow = row;
            const transport = row?.transport;
            const boot = entry.remote ? [] : (boots.get(entry.serial) ?? []);
            const check = entry.handback;
            if (check) {
                const tracked = originalRow(matches, check.row);
                const stillOpaque =
                    tracked?.state === "unknown" &&
                    check.row.state === "unknown" &&
                    !check.returning;
                if (
                    boot.length ||
                    !this.online ||
                    !tracked ||
                    (!stillOpaque && !handoffStates.has(tracked.state)) ||
                    tracked.state === "device" ||
                    (snapshot !== undefined && tracked.state === "detached" && check.returning)
                ) {
                    check.cancel.abort();
                } else if (tracked.state !== check.row.state) {
                    check.returning = true;
                    check.row = tracked;
                }
            }
            if (handoff) {
                // On 35.0.2 the helper tracks the exact USB transport in proto
                // while our text tracker reads unknown. Repeated snapshots from
                // other phones are not an attach transition. An actual gap or
                // a return to unknown after a transition still vetoes late reads.
                const opaque =
                    row?.state === "unknown" &&
                    !handoff.shadow &&
                    (!handoff.attaching() ||
                        (previous?.state === "unknown" && handoff.phase !== "returning"));
                if (!this.online || !row) handoff.gap = true;
                else if (opaque) handoff.opaque = true;
                else if (!handoffStates.has(row.state)) handoff.gap = true;
                // A missing single row alone is inconclusive. Check *raw*
                // claims too, including fields invalidated by the parser.
                const changed = handoff.shadow
                    ? !pair
                    : row
                      ? matches.length !== 1 ||
                        row.serial !== handoff.serial ||
                        row.usb !== handoff.usb ||
                        transport !== handoff.transport
                      : paths.has(`usb:${handoff.usb}`) ||
                        claims.has(`transport_id:${handoff.transport}`);
                if (changed || boot.length) handoff.invalidate();
                else if (snapshot !== undefined && row?.state === "detached") {
                    // Never take over a subsequent detach by another user.
                    if (handoff.phase === "returning") handoff.invalidate();
                    else handoff.phase = "detached";
                } else if (snapshot !== undefined && row) {
                    if (handoff.attaching() && !opaque) handoff.phase = "returning";
                    else if (
                        handoff.phase === "detached" ||
                        (handoff.phase === "leaving" && row.state === "device")
                    )
                        handoff.invalidate();
                    else if (row.state !== "device") handoff.phase = "leaving";
                }
            }
            if (
                entry.id !== recheck &&
                !boot.length &&
                ((!handoff?.shadow && matches.length === 1) || !!pair) &&
                previous?.shadow === row.shadow &&
                row.serial === entry.serial &&
                row.state === "device" &&
                previous?.usb === row.usb &&
                entry.transport === transport
            )
                continue;
            if (!row && boot.length === 1 && entry.bootSerial === boot[0]) continue;
            // All probes and results belong to one enumeration, not just the serial.
            entry.inspection?.abort();
            entry.inspection = undefined;
            entry.web = undefined;
            entry.pending = undefined;
            entry.nextProbe = undefined;
            entry.nextPing = undefined;
            if (entry.connection) entry.connection.onlineSince = undefined;
            entry.readiness = undefined;
            entry.bootId = undefined;
            entry.report = undefined;
            entry.android = undefined;
            entry.battery = undefined;
            entry.transport = undefined;
            entry.enumeration = undefined;
            entry.bootSerial = undefined;
            if (
                boot.length > 1 ||
                (boot.length && row) ||
                ((handoff?.shadow || matches.length > 1) && !pair) ||
                (row &&
                    (row.serial !== entry.serial ||
                        !Number.isSafeInteger(transport) ||
                        transport <= 0))
            ) {
                entry.state = "conflict";
                continue;
            }
            if (boot.length) {
                entry.bootSerial = boot[0];
                const modes = this.profiles.get(entry.serial)?.modes;
                if (modes && ![modes.bootloader, modes.fastbootd].includes(boot[0])) {
                    entry.state = "conflict";
                    continue;
                }
                entry.inspection = new AbortController();
                if (modes && modes.bootloader !== modes.fastbootd) {
                    entry.state = "checking";
                    void this.inspectBoot(entry, boot[0], modes, entry.inspection.signal);
                } else {
                    entry.hardware = entry.serial;
                    entry.state = "fastboot";
                }
                continue;
            }
            if (row) entry.adbSeen = true;
            if (!row || row.state !== "device") {
                entry.state =
                    row?.state === "detached" || row?.state === "unauthorized"
                        ? row.state
                        : "offline";
                continue;
            }
            // T can come back while the exporter is still checking its attach.
            // Retire the old USB route, but don't probe it in parallel. Child
            // close calls recheckUsb and starts a completely new pair proof.
            if (entry.handoff) {
                entry.state = "checking";
                continue;
            }
            entry.transport = transport;
            // A persisted grant may already have hardware. Do not advertise an
            // offline hint, route or new model until the entire proof succeeds.
            entry.state = pair ? "conflict" : "checking";
            entry.model = pair ? "" : row.model || "";
            this.identify(entry, transport);
        }
        this.changed();
        this.retry();
    }
    // Distinct mode serials are not interchangeable. Keep the channel closed if
    // this bootloader cannot confirm which side of the mapping is active.
    private async inspectBoot(
        entry: Entry,
        serial: string,
        modes: ModeSerials,
        signal: AbortSignal,
    ) {
        while (!signal.aborted && this.fastboot) {
            const role = await this.fastboot.mode(serial, signal).catch(() => undefined);
            if (signal.aborted) return;
            if (role) {
                if (serial === modes[role]) {
                    entry.hardware = entry.serial;
                    entry.state = "fastboot";
                } else entry.state = "conflict";
                this.changed();
                return;
            }
            await delay(15000, undefined, { signal, ref: false }).catch(() => {});
        }
    }
    private identify(entry: Entry, transport: number) {
        if (!entry.remote) {
            void this.inspect(entry, transport);
            return;
        }
        // ADB can report the entire fleet at once. Queue overflow for the next tick.
        if (this.identifying >= 8) return;
        this.identifying++;
        void this.inspect(entry, transport).finally(() => this.identifying--);
    }
    private async confirmPair(entry: Entry, row: AdbRow, signal: AbortSignal) {
        const { serial, usb, transport, shadow } = row;
        if (!usb || !shadow || !validSerial(serial)) return;
        const aliases = new Set([serial, ...Object.values(this.profiles.get(serial)?.modes ?? {})]);
        const rows = adbRows(await adbList(this.port, signal)).rows.filter(r =>
            aliases.has(r.serial),
        );
        const active = pairedRow(rows);
        if (
            !active ||
            active.serial !== serial ||
            active.usb !== usb ||
            active.transport !== transport ||
            active.shadow !== shadow
        )
            return;
        signal.throwIfAborted();
        return usbEnumeration(serial, usb, aliases);
    }
    private async inspect(entry: Entry, transport: number) {
        const inspection = new AbortController();
        entry.inspection = inspection;
        const current = () =>
            entry.inspection === inspection &&
            entry.transport === transport &&
            this.entries.has(entry.id);
        try {
            const row = entry.adbRow;
            const pair = row?.shadow ? row : undefined;
            const signal = AbortSignal.any([inspection.signal, AbortSignal.timeout(12000)]);
            const before = pair && (await this.confirmPair(entry, pair, signal));
            if (
                pair &&
                (!before || (await usbSerial(this.port, transport, signal)) !== entry.serial)
            )
                throw Error("USB identity not confirmed");
            if (!current()) return;
            const features = await adb(this.port, "-t", String(transport), "features");
            if (pair) {
                if (before !== (await this.confirmPair(entry, pair, signal)))
                    throw Error("USB enumeration changed");
                signal.throwIfAborted();
                if (!current()) return;
                entry.enumeration = before;
                entry.model = pair.model || "";
            }
            if (!current()) return;
            // TCP addresses may be reassigned. Never restore a lease solely by IP.
            const hardware = entry.remote
                ? await adb(this.port, "-t", String(transport), "shell", "getprop", "ro.serialno")
                : entry.serial;
            if (!current()) return;
            if (
                !validSerial(hardware) ||
                this.profiles.primary(hardware) !== hardware ||
                (entry.hardware && entry.hardware !== hardware)
            ) {
                entry.state = "changed";
            } else {
                if (entry.remote && !entry.hardware) this.remotes.confirm(entry.serial, hardware);
                entry.hardware = hardware;
                entry.state = "device";
                if (entry.connection) {
                    entry.retry = 0;
                    entry.retryCount = 0;
                    if (entry.seenOnline) entry.connection.reconnects++;
                    entry.seenOnline = true;
                    entry.connection.onlineSince = Date.now();
                    this.touch(entry.connection);
                    entry.nextProbe = 0;
                }
                entry.readiness = "waiting";
                entry.features = features.split(/\s+/).join(",");
            }
            this.changed();
        } catch {
            if (current())
                setTimeout(() => {
                    if (current()) {
                        entry.inspection = undefined;
                        this.identify(entry, transport);
                    }
                }, 3000);
            return;
        }
        // Optional metadata must never gate identification or cause a retry loop.
        if (entry.state !== "device") return;
        if (!entry.remote) void this.monitorReady(entry, transport, inspection.signal);
        else if (this.maintaining < 16) void this.testRemote(entry, true);
        const shell = (...args: string[]) =>
            adb(this.port, "-t", String(transport), "shell", ...args).catch(() => "");
        const [android, battery] = await Promise.all([
            shell("getprop", "ro.build.version.release"),
            shell("dumpsys", "battery"),
        ]);
        if (!current()) return;
        if (android && android.length <= 64) entry.android = android;
        const level = Number(/^\s*level:\s*(\d+)\s*$/m.exec(battery)?.[1]);
        const scale = Number(/^\s*scale:\s*(\d+)\s*$/m.exec(battery)?.[1] ?? 100);
        if (scale > 0 && level <= scale) entry.battery = Math.round((level * 100) / scale);
    }
    private acceptReadiness(
        entry: Entry,
        { readiness, bootId }: Awaited<ReturnType<typeof probe>>,
    ) {
        if (entry.readiness !== readiness || entry.bootId !== bootId) {
            entry.readiness = readiness;
            entry.bootId = bootId;
            this.changed();
        }
    }
    private async monitorReady(entry: Entry, transport: number, signal: AbortSignal) {
        // USB transports retain continuous readiness monitoring.
        while (!signal.aborted) {
            const result = await probe(this.port, transport, signal).catch(() => ({
                // Only a successful Shell with an unknown unlock state is unconfirmed.
                readiness: "waiting" as const,
                bootId: undefined,
            }));
            if (signal.aborted || entry.inspection?.signal !== signal) return;
            this.acceptReadiness(entry, result);
            await delay(probeDelay(result.readiness), undefined, { signal, ref: false }).catch(
                () => {},
            );
        }
    }
    async check(id: string) {
        const d = this.entries.get(id);
        if (!d?.inspection || !["device", "fastboot"].includes(d.state))
            throw Error("设备尚未连接");
        if (this.checking.has(id)) throw Error("此设备正在自检");
        const signal = this.webSignal(id);
        this.checking.add(id);
        try {
            const report = d.transport
                ? await selfCheck(this.port, d.transport, signal)
                : d.bootSerial && this.fastboot
                  ? await this.fastboot.check(d.bootSerial, signal)
                  : undefined;
            if (signal.aborted || !report) throw Error("自检期间设备已切换，请重试");
            d.report = report;
            if (d.connection && report.checks.some(check => check.state === "pass"))
                this.touch(d.connection);
        } finally {
            this.checking.delete(id);
        }
    }
    private async watchFastboot(fastboot: Fastboot) {
        let failed = false;
        while (this.fastboot === fastboot) {
            let current: Map<string, number>;
            try {
                current = await fastboot.scan();
                if (this.fastboot !== fastboot) return;
                failed = false;
            } catch {
                if (this.fastboot !== fastboot) return;
                if (!failed) console.warn("Fastboot 枚举失败，请检查本机工具路径和 USB 权限");
                failed = true;
                current = new Map();
            }
            if (
                current.size !== this.bootDevices.size ||
                [...current].some(([s, n]) => this.bootDevices.get(s) !== n)
            ) {
                this.bootDevices = current;
                this.refresh();
            }
            await delay(failed ? 10000 : 2000);
        }
    }
    private async watch(signal: AbortSignal) {
        while (!signal.aborted) {
            try {
                // Only the source profile's existing-only adapter accepts this
                // read-only check. Never try start-server on a failed check.
                await adb(this.port, this.managedAdb ? "staff-check" : "start-server");
                if (signal.aborted) return;
                await adbList(this.port, signal, list => {
                    this.online = true;
                    this.refresh(list);
                });
            } catch {
                if (signal.aborted) return;
                if (this.online) console.warn("本机 ADB 连接中断，等待恢复");
                this.online = false;
                this.refresh("");
                await delay(3000);
            }
        }
    }
}
