import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AdbServerClient } from "@yume-chan/adb";
import { AdbServerNodeTcpConnector } from "@yume-chan/adb-server-node-tcp";
import { adb } from "../shared/adb.js";
import type { ConnectionInfo, ConnectionPolicy, DeviceView, ModeSerials } from "../shared/admin.js";
import { Profiles, validSerial } from "./profiles.js";
import { Remotes } from "./remotes.js";
import { heartbeat, probe, selfCheck } from "../shared/adb-checks.js";
import { Fastboot } from "./fastboot.js";

interface Entry extends Omit<DeviceView, "occupants"> {
    transport?: number;
    bootId?: string;
    inspection?: AbortController;
    web?: AbortController;
    adbSeen?: boolean;
    adbRow?: AdbRow;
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
}

// parseDeviceList filters out detached, authorizing and other nonstandard
// states. They still occupy a serial (including mode aliases) and a transport.
function adbRows(text: string) {
    const rows: AdbRow[] = [];
    const claims = new Map<string, AdbRow>();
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
        for (const field of columns) {
            if (!field.startsWith("usb:") && !field.startsWith("transport_id:")) continue;
            const prior = claims.get(field);
            if (prior) prior.transport = row.transport = 0;
            else claims.set(field, row);
        }
        rows.push(row);
    }
    return rows;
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
    private bootDevices = new Map<string, number>();
    readonly client: AdbServerClient;
    constructor(
        readonly port: number,
        private readonly changed: () => void,
        private readonly home: string,
    ) {
        this.profiles = new Profiles(home);
        this.remotes = new Remotes(home);
        // Restore address, identity pin and policy. Statistics and leases stay process-local.
        for (const [address, { hardware }] of this.remotes.entries())
            this.register(address, true).hardware = hardware ?? undefined;
        this.client = new AdbServerClient(
            new AdbServerNodeTcpConnector({ host: "127.0.0.1", port }),
        );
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
            this.refresh(this.latestList);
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
                readiness,
                connection,
                report,
            }) => ({
                alias: hardware && this.profiles.get(hardware)?.alias,
                note: hardware && this.profiles.get(hardware)?.note,
                modes: remote ? undefined : this.profiles.get(serial)?.modes,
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
        this.register(this.remotes.add(address), true);
        // An already connected TCP transport may not trigger another track-devices event.
        this.refresh(this.latestList);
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
    // Web operations end on either a new enumeration or USB takeover. The
    // background inspection must survive takeover to verify a later handback.
    webSignal(id: string) {
        const entry = this.entries.get(id);
        if (!entry?.inspection) throw Error("设备尚未连接");
        entry.web ??= new AbortController();
        return AbortSignal.any([entry.inspection.signal, entry.web.signal]);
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
        this.refresh(this.latestList);
    }
    // Preserve only the original device annotations, never a raw host list or its
    // transport IDs. The client numbers transports in its own namespace.
    adbDetails(serial: string, transport: number) {
        for (const line of this.latestList.split("\n")) {
            const [name, state, ...fields] = line.trim().split(/\s+/);
            if (
                name !== serial ||
                state !== "device" ||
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
    // The tracker may coalesce detach/attach, or see a new transport before the
    // helper finishes. Neither one's earlier probe can confirm a later handback.
    recheckUsb(id: string) {
        if (this.entries.get(id)?.state === "device") this.refresh(this.latestList, id);
    }
    private refresh(text: string, recheck?: string) {
        this.latestList = text;
        const rows = adbRows(text);
        const known = new Set(Array.from(this.entries.values(), d => d.serial));
        const primary = (serial: string) => this.profiles.primary(serial);
        const byDevice = new Map<string, typeof rows>();
        for (const row of rows) {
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
            const row = matches[0];
            const previous = entry.adbRow;
            entry.adbRow = row;
            const transport = row?.transport;
            const boot = entry.remote ? [] : (boots.get(entry.serial) ?? []);
            if (
                entry.id !== recheck &&
                !boot.length &&
                matches.length === 1 &&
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
            entry.bootSerial = undefined;
            if (
                boot.length > 1 ||
                (boot.length && row) ||
                matches.length > 1 ||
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
            entry.transport = transport;
            entry.state = "checking";
            entry.model = row.model || "";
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
    private async inspect(entry: Entry, transport: number) {
        const inspection = new AbortController();
        entry.inspection = inspection;
        const current = () =>
            entry.inspection === inspection &&
            entry.transport === transport &&
            this.entries.has(entry.id);
        try {
            const features = await adb(this.port, "-t", String(transport), "features");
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
                this.refresh(this.latestList);
            }
            await delay(failed ? 10000 : 2000);
        }
    }
    private async watch(signal: AbortSignal) {
        while (!signal.aborted) {
            try {
                await adb(this.port, "start-server");
                if (signal.aborted) return;
                const stream = await this.client.createConnection("host:track-devices-l", {
                    signal,
                });
                try {
                    for (;;) {
                        const list = await stream.readString();
                        if (signal.aborted) return;
                        this.online = true;
                        this.refresh(list);
                    }
                } finally {
                    await stream.dispose();
                }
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
