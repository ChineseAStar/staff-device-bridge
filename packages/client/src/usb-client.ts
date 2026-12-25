import { randomInt } from "node:crypto";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { adb } from "../../../shared/adb.js";
import type { UsbStatus } from "../../../shared/checks.js";
import { probe } from "../../../shared/adb-checks.js";
import { messages, type Attached, type UsbTarget } from "../../../shared/wire.js";
import { adbList } from "./status.js";
import type { HostAdb } from "./usb-host.js";

function same(a: UsbTarget, b: UsbTarget) {
    return a.id === b.id && a.serial === b.serial && a.mode === b.mode;
}

interface Mount {
    target: UsbTarget;
    socket: Socket;
    mounted: boolean;
    bus: string;
    status: UsbStatus;
    bootId?: string;
}

export class UsbClient {
    private mounts = new Map<string, Mount>();
    constructor(
        private port: number,
        private open: (device: string, ready: (stream: Socket) => void) => Socket,
        private log: (message: string) => void,
        private changed: () => void,
        private readonly hostAdb?: HostAdb,
    ) {}

    sync(devices: Attached[], targets: UsbTarget[] | undefined) {
        if (
            !Array.isArray(targets) ||
            targets.length > devices.length ||
            targets.some(
                t =>
                    !t ||
                    !devices.some(d => d.id === t.id) ||
                    typeof t.serial !== "string" ||
                    !/^[\w.-]{1,128}$/.test(t.serial) ||
                    !["adb", "fastboot"].includes(t.mode),
            ) ||
            new Set(targets.map(t => t.id)).size !== targets.length ||
            new Set(targets.map(t => t.serial)).size !== targets.length
        )
            throw Error("Invalid USB targets");
        for (const [id, mount] of this.mounts) {
            if (!targets.some(t => same(t, mount.target))) {
                this.mounts.delete(id);
                mount.socket.destroy();
            }
        }
        for (const target of targets) {
            const { id, mode } = target;
            if (this.mounts.has(id)) continue;
            const bus = randomInt(0x01000000, 0x80000000).toString(16).padStart(8, "0");
            const controller = new AbortController();
            const socket = this.open(`usb:${id}:${mode}:${bus}`, stream => {
                messages(stream, input => {
                    if (mount.mounted || !same(input as UsbTarget, target)) return stream.destroy();
                    mount.mounted = true;
                    this.changed();
                    this.log(`USB ${mode} mounted [${id.slice(0, 8)}]`);
                    if (mode === "adb") void this.monitor(mount, controller.signal);
                });
            });
            const mount: Mount = { target, socket, bus, mounted: false, status: "mounted" };
            this.mounts.set(id, mount);
            // Retry on the next control update, never from stale cached grants.
            socket.once("close", () => {
                controller.abort();
                const forget = () => {
                    if (this.mounts.get(id) === mount) this.mounts.delete(id);
                };
                if (mount.mounted) forget();
                else setTimeout(forget, 2000).unref();
                this.log(
                    `USB ${mode} ${mount.mounted ? "unmounted" : "not mounted"} [${id.slice(0, 8)}]`,
                );
            });
        }
    }

    private async monitor(mount: Mount, signal: AbortSignal) {
        while (!signal.aborted) {
            const previous = mount.status;
            const session = this.hostAdb?.signal;
            const active = session ? AbortSignal.any([signal, session]) : signal;
            try {
                if (this.hostAdb && !session) throw Error("Private adb unavailable");
                const listing = this.hostAdb
                    ? await adbList(
                          this.port,
                          AbortSignal.any([active, AbortSignal.timeout(4000)]),
                          true,
                      )
                    : await adb(this.port, "devices", "-l");
                const rows = listing
                    .split("\n")
                    .map(line => line.trim().split(/\s+/))
                    .filter(row => row[0] === mount.target.serial);
                const row = rows[0];
                const transport = Number(
                    row?.find(field => field.startsWith("transport_id:"))?.slice(13),
                );
                active.throwIfAborted();
                if (
                    rows.length === 1 &&
                    row[1] === "device" &&
                    row.some(field => field.startsWith("usb:")) &&
                    transport
                ) {
                    const result = await probe(this.port, transport, active);
                    mount.status = result.readiness;
                    mount.bootId = result.bootId;
                } else {
                    mount.status = row?.[1] === "unauthorized" ? "unauthorized" : "offline";
                    mount.bootId = undefined;
                }
            } catch {
                mount.status = "unavailable";
                mount.bootId = undefined;
            }
            if (!signal.aborted && previous !== mount.status) this.changed();
            await delay(mount.status === "ready" ? 10000 : 3000, undefined, {
                signal: active,
            }).catch(() => {});
        }
    }

    feedback() {
        const reports = [];
        for (const [id, mount] of this.mounts) {
            if (mount.mounted && !mount.socket.destroyed)
                reports.push({ id, bus: mount.bus, status: mount.status });
        }
        return JSON.stringify(reports) + "\n";
    }

    view(id: string) {
        const mount = this.mounts.get(id);
        if (!mount?.mounted || mount.socket.destroyed) return;
        const online = mount.target.mode === "adb";
        return {
            online,
            fastboot: !online,
            adb: online ? mount.target.serial : "",
            active: online,
            status: online ? mount.status : "fastboot",
            bootId: mount.bootId ?? "",
        };
    }
}
