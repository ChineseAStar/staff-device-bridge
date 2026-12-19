import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { AdbServerClient } from "@yume-chan/adb";
import { AdbServerNodeTcpConnector } from "@yume-chan/adb-server-node-tcp";
import { adb } from "../shared/adb.js";
import type { DeviceView } from "../shared/admin.js";
import { Fastboot } from "./fastboot.js";

interface Entry extends DeviceView {
    transport?: number;
    inspection?: symbol;
    features: string;
    hardware?: string;
    retry: number;
}

export class Devices {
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
        this.fastboot = fastbootPath ? new Fastboot(fastbootPath, this.home) : undefined;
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
            ({ id, serial, model, remote, state, paused, android, battery }) => ({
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
            id: randomUUID(),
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
        const [host, port, ...extra] = address.split(":");
        if (
            extra.length ||
            !isIPv4(host) ||
            host.startsWith("127.") ||
            host === "0.0.0.0" ||
            !/^\d{1,5}$/.test(port) ||
            Number(port) < 1 ||
            Number(port) > 65535
        )
            throw Error("请指定已授权的远程 ADB IPv4:端口");
        const serial = `${host}:${Number(port)}`;
        if ([...this.entries.values()].some(d => d.serial === serial)) throw Error("设备已登记");
        this.register(serial, true);
        // An already connected TCP transport may not trigger another track-devices event.
        this.refresh(this.latestList);
        this.retry();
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
    private refresh(text: string) {
        this.latestList = text;
        const rows = AdbServerClient.parseDeviceList(text, ["device", "offline", "unauthorized"]);
        const usb = new Set(
            text
                .split("\n")
                .filter(line => /\susb:\S+/.test(line))
                .map(line => line.split(/\s/)[0]),
        );
        const seen = new Set(Array.from(this.entries.values(), d => d.serial));
        for (const { serial } of rows) {
            // Do not import arbitrary Wi-Fi, emulator or other staff-device endpoints.
            if (
                !seen.has(serial) &&
                !serial.includes(":") &&
                !serial.startsWith("emulator-") &&
                (usb.has(serial) || /^[a-zA-Z0-9._-]+$/.test(serial))
            ) {
                this.register(serial, false);
                seen.add(serial);
            }
        }
        for (const serial of this.bootDevices.keys()) {
            if (!seen.has(serial)) this.register(serial, false);
        }
        for (const entry of this.entries.values()) {
            const matches = rows.filter(row => row.serial === entry.serial);
            const row = matches[0];
            const transport = Number(row?.transportId);
            const boot = entry.remote ? 0 : (this.bootDevices.get(entry.serial) ?? 0);
            if (
                !boot &&
                matches.length === 1 &&
                row.state === "device" &&
                entry.transport === transport
            )
                continue;
            entry.android = undefined;
            entry.battery = undefined;
            if (
                boot > 1 ||
                (boot && row) ||
                matches.length > 1 ||
                (row && !Number.isSafeInteger(transport))
            ) {
                entry.transport = undefined;
                entry.state = "conflict";
                continue;
            }
            if (boot) {
                entry.transport = undefined;
                entry.hardware = entry.serial;
                entry.state = "fastboot";
                continue;
            }
            if (!row || row.state !== "device") {
                entry.transport = undefined;
                entry.state = row?.state ?? "offline";
                continue;
            }
            entry.transport = transport;
            entry.state = "checking";
            entry.model = row.model || "";
            void this.inspect(entry, transport);
        }
        this.changed();
    }
    private async inspect(entry: Entry, transport: number) {
        const inspection = Symbol();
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
                !/^[a-zA-Z0-9._-]+$/.test(hardware) ||
                /^(unknown|0+|\?+)$/i.test(hardware) ||
                (entry.hardware && entry.hardware !== hardware)
            ) {
                entry.state = "changed";
            } else {
                entry.hardware = hardware;
                entry.state = "device";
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
