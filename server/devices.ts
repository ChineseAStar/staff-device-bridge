import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AdbServerClient } from "@yume-chan/adb";
import { AdbServerNodeTcpConnector } from "@yume-chan/adb-server-node-tcp";
import { adb } from "../shared/adb.js";
import type { DeviceView, ModeSerials } from "../shared/admin.js";
import { Profiles, validSerial } from "./profiles.js";
import { Remotes } from "./remotes.js";
import { probe, selfCheck } from "./checks.js";
import { Fastboot } from "./fastboot.js";

interface Entry extends DeviceView {
    transport?: number;
    bootId?: string;
    inspection?: AbortController;
    adbSeen?: boolean;
    features: string;
    hardware?: string;
    retry: number;
}

export class Devices {
    readonly profiles: Profiles;
    private readonly remotes: Remotes;
    private checking = new Set<string>();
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
        // Restore only the address and identity pin. Live IDs and leases are process-local.
        for (const [address, hardware] of this.remotes.entries())
            this.register(address, true).hardware = hardware ?? undefined;
        this.client = new AdbServerClient(
            new AdbServerNodeTcpConnector({ host: "127.0.0.1", port }),
        );
        setInterval(() => this.retry(), 5000).unref();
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
    list(): DeviceView[] {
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
                bootSerial,
                readiness,
                report,
            }) => ({
                alias: hardware && this.profiles.get(hardware)?.alias,
                note: hardware && this.profiles.get(hardware)?.note,
                modes: remote ? undefined : this.profiles.get(serial)?.modes,
                bootSerial,
                readiness,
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
    private register(serial: string, remote: boolean) {
        const item: Entry = {
            id: (!remote && this.profiles.get(serial)?.id) || randomUUID(),
            remote,
            serial,
            state: "offline",
            features: "",
            model: "",
            paused: false,
            retry: 0,
        };
        this.entries.set(item.id, item);
        return item;
    }
    addRemote(address: string) {
        this.register(this.remotes.add(address), true);
        // An already connected TCP transport may not trigger another track-devices event.
        this.refresh(this.latestList);
    }
    private retry() {
        if (!this.online) return;
        for (const entry of this.entries.values()) {
            if (entry.remote && entry.state === "offline" && Date.now() >= entry.retry) {
                entry.retry = Date.now() + 15000;
                void adb(this.port, "connect", entry.serial).catch(() => {});
            }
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
    private refresh(text: string) {
        this.latestList = text;
        const rows = AdbServerClient.parseDeviceList(text, ["device", "offline", "unauthorized"]);
        const known = new Set(Array.from(this.entries.values(), d => d.serial));
        const primary = (serial: string) => this.profiles.primary(serial);
        const boots = new Map<string, string[]>();
        for (const [serial, count] of this.bootDevices) {
            const root = primary(serial);
            const found = boots.get(root) ?? [];
            for (let i = 0; i < count; i++) found.push(serial);
            boots.set(root, found);
        }
        for (const serial of [...rows.map(r => primary(r.serial)), ...boots.keys()]) {
            if (validSerial(serial) && !known.has(serial)) {
                this.register(serial, false);
                known.add(serial);
            }
        }
        for (const entry of this.entries.values()) {
            const matches = rows.filter(row => primary(row.serial) === entry.serial);
            const row = matches[0];
            const transport = Number(row?.transportId);
            const boot = entry.remote ? [] : (boots.get(entry.serial) ?? []);
            if (
                !boot.length &&
                matches.length === 1 &&
                row.serial === entry.serial &&
                row.state === "device" &&
                entry.transport === transport
            )
                continue;
            if (!row && boot.length === 1 && entry.bootSerial === boot[0]) continue;
            // All probes and results belong to one enumeration, not just the serial.
            entry.inspection?.abort();
            entry.inspection = undefined;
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
                entry.state = row?.state ?? "offline";
                continue;
            }
            entry.transport = transport;
            entry.state = "checking";
            entry.model = row.model || "";
            void this.inspect(entry, transport);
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
                entry.readiness = "waiting";
                entry.features = features.split(/\s+/).join(",");
            }
            this.changed();
        } catch {
            if (current())
                setTimeout(() => {
                    if (current()) void this.inspect(entry, transport);
                }, 3000);
            return;
        }
        // Optional metadata must never gate identification or cause a retry loop.
        if (entry.state !== "device") return;
        void this.monitorReady(entry, transport, inspection.signal);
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
    private async monitorReady(entry: Entry, transport: number, signal: AbortSignal) {
        // Keep adb available to diagnostics even when Android is not test-ready.
        while (!signal.aborted) {
            const { readiness: state, bootId } = await probe(this.port, transport, signal).catch(
                () => ({ readiness: "unconfirmed" as const, bootId: undefined }),
            );
            if (signal.aborted || entry.inspection?.signal !== signal) return;
            if (entry.readiness !== state || entry.bootId !== bootId) {
                entry.readiness = state;
                entry.bootId = bootId;
                this.changed();
            }
            const ms =
                state === "ready"
                    ? 60000
                    : state === "unconfirmed" || state === "locked"
                      ? 15000
                      : 3000;
            await delay(ms, undefined, { signal, ref: false }).catch(() => {});
        }
    }
    async check(id: string) {
        const d = this.entries.get(id);
        if (!d?.inspection || !["device", "fastboot"].includes(d.state))
            throw Error("设备尚未连接");
        if (this.checking.has(id)) throw Error("此设备正在自检");
        const signal = d.inspection.signal;
        this.checking.add(id);
        try {
            const report = d.transport
                ? await selfCheck(this.port, d.transport, signal)
                : d.bootSerial && this.fastboot
                  ? await this.fastboot.check(d.bootSerial, signal)
                  : undefined;
            if (signal.aborted || !report) throw Error("自检期间设备已切换，请重试");
            d.report = report;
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
