import { randomBytes, randomInt } from "node:crypto";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { adb } from "../../../shared/adb.js";
import type { UsbStatus } from "../../../shared/checks.js";
import { probe } from "../../../shared/adb-checks.js";
import { messages, type Attached, type UsbClosed, type UsbTarget } from "../../../shared/wire.js";
import { adbList, queryAdb } from "./status.js";
import type { NativeTarget } from "./adb-server.js";
import type { HostAdb } from "./usb-host.js";
import { adbRows, UsbWebTracker, type UsbObservation } from "./usb-web-target.js";

export interface UsbWebTarget {
    port: number;
    transport: number;
    signal: AbortSignal;
    verify(signal: AbortSignal): Promise<void>;
}

function same(a: UsbTarget, b: UsbTarget) {
    return a.id === b.id && a.serial === b.serial && a.mode === b.mode;
}

interface Mount {
    target: UsbTarget;
    socket: Socket;
    controller: AbortController;
    mounted: boolean;
    bus: string;
    status: UsbStatus;
    bootId?: string;
    usbPath?: string;
    route?: NativeTarget & { revoke: AbortController };
    webCapable?: boolean;
    tracker?: UsbWebTracker;
}

export class UsbClient {
    private mounts = new Map<string, Mount>();
    private webEnabled = false;
    private webFeedbackPending = false;
    constructor(
        private port: number,
        private open: (device: string, ready: (stream: Socket) => void) => Socket,
        private log: (message: string) => void,
        private changed: (closed?: UsbClosed) => void,
        private readonly hostAdb?: HostAdb,
        private readonly mixed = false,
    ) {}

    sync(devices: Attached[], targets: UsbTarget[] | undefined, webEnabled = false) {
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
        this.webEnabled = webEnabled === true;
        for (const [id, mount] of this.mounts) {
            if (!targets.some(t => same(t, mount.target))) {
                this.mounts.delete(id);
                mount.controller.abort();
                mount.socket.destroy();
            } else if (!this.webEnabled) {
                mount.tracker?.close();
                mount.tracker = undefined;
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
                    // Only the local receiver can attest the granted VHCI port. Older
                    // mixed receivers already provide the path but not the web flag.
                    const { usbPath: path, usbWeb } = input as {
                        usbPath?: unknown;
                        usbWeb?: unknown;
                    };
                    if (typeof path === "string" && /^[1-9]\d*-[1-9]\d*$/.test(path)) {
                        mount.usbPath = `usb:${path}`;
                        mount.webCapable =
                            usbWeb === 1 && path.split("-").every(n => Number(n) <= 255);
                    } else if (this.mixed) return stream.destroy();
                    mount.mounted = true;
                    this.changed();
                    this.log(`USB ${mode} mounted [${id.slice(0, 8)}]`);
                    if (mode === "adb") void this.monitor(mount);
                });
            });
            const mount: Mount = {
                target,
                socket,
                controller,
                bus,
                mounted: false,
                status: "mounted",
            };
            this.mounts.set(id, mount);
            socket.once("end", () => mount.tracker?.close());
            socket.once("error", () => mount.tracker?.close());
            // Retry on the next control update, never from stale cached grants.
            socket.once("close", () => {
                controller.abort();
                const forget = () => {
                    if (this.mounts.get(id) === mount) this.mounts.delete(id);
                };
                // The receiver may disappear even before its local mount ACK.
                // A delayed close must not be reported on a replacement lease.
                const current = this.mounts.get(id) === mount;
                if (mount.mounted) forget();
                else setTimeout(forget, 2000).unref();
                if (current) this.changed({ id, bus });
                this.log(
                    `USB ${mode} ${mount.mounted ? "unmounted" : "not mounted"} [${id.slice(0, 8)}]`,
                );
            });
        }
    }

    routes(): NativeTarget[] {
        return [...this.mounts.values()].flatMap(m =>
            m.route && !m.socket.destroyed && !m.route.signal.aborted ? [m.route] : [],
        );
    }

    webTarget(id: string, bus: string, web: string): UsbWebTarget | undefined {
        const mount = this.mounts.get(id);
        if (mount && mount.bus === bus && !mount.route?.signal.aborted)
            return mount.tracker?.target(web);
    }

    // A tracker can lose its grant during sync (before main replaces its snapshot).
    // Revoke synchronously but coalesce notifications outside the control callback.
    private webLost = () => {
        if (this.webFeedbackPending) return;
        this.webFeedbackPending = true;
        void Promise.resolve()
            .then(() => {
                this.webFeedbackPending = false;
                this.changed();
            })
            .catch(() => this.log("USB web feedback unavailable"));
    };

    // Only reconnect on a normal monitor tick. Tracker failures must never
    // restart adb, trigger a probe, or change the native gateway route.
    private track(mount: Mount, active: AbortSignal, session?: AbortSignal) {
        if (!this.webEnabled || !mount.webCapable || !mount.usbPath || active.aborted) return;
        if (mount.tracker?.live) return mount.tracker;
        try {
            mount.tracker = new UsbWebTracker(
                this.port,
                mount.target.serial,
                mount.usbPath,
                active,
                () =>
                    this.webEnabled &&
                    this.mounts.get(mount.target.id) === mount &&
                    !mount.socket.destroyed &&
                    !mount.socket.readableEnded &&
                    this.hostAdb?.signal === session,
                this.webLost,
            );
            return mount.tracker;
        } catch {
            // Optional local subscription unavailable; keep the normal monitor running.
        }
    }

    private publish(
        mount: Mount,
        status: UsbStatus,
        route?: Mount["route"],
        bootId?: string,
        observed?: UsbObservation,
    ) {
        if (mount.controller.signal.aborted || mount.socket.destroyed) return;
        const old = mount.route;
        const webChanged = mount.tracker?.confirm(observed, bootId);
        if (!webChanged && old === route && mount.status === status && mount.bootId === bootId)
            return;
        mount.route = route;
        mount.status = status;
        mount.bootId = bootId;
        if (old !== route) old?.revoke.abort();
        this.changed();
    }

    private async monitor(mount: Mount) {
        const { signal } = mount.controller;
        while (!signal.aborted && !mount.socket.destroyed) {
            let route = mount.route;
            const session = this.hostAdb?.signal;
            const active = session ? AbortSignal.any([signal, session]) : signal;
            try {
                if (this.hostAdb && !session) {
                    mount.tracker?.close();
                    throw Error("Private adb unavailable");
                }
                const tracker = this.track(mount, active, session);
                const listing = this.hostAdb
                    ? await adbList(
                          this.port,
                          AbortSignal.any([active, AbortSignal.timeout(4000)]),
                          true,
                      )
                    : await adb(this.port, "devices", "-l");
                const list = adbRows(listing);
                const observed = tracker?.match(list);
                const rows = list.filter(row => row[0] === mount.target.serial);
                const row = rows[0];
                const ids = row?.filter(field => field.startsWith("transport_id:"));
                const transport = Number(ids?.[0]?.slice(13));
                const paths = row?.filter(field => field.startsWith("usb:"));
                active.throwIfAborted();
                if (
                    rows.length === 1 &&
                    row[1] === "device" &&
                    paths.length === 1 &&
                    ids.length === 1 &&
                    Number.isSafeInteger(transport) &&
                    transport > 0 &&
                    (!this.mixed ||
                        (session &&
                            paths[0] === mount.usbPath &&
                            !list.some(
                                r => r !== row && (r.includes(paths[0]) || r.includes(ids[0])),
                            )))
                ) {
                    if (
                        this.mixed &&
                        (!route || route.signal.aborted || route.transportId !== transport)
                    ) {
                        // Other mounts and control updates can publish during either await.
                        // Retire the old channel before even asking for the new features.
                        this.publish(mount, "waiting");
                        const features = await queryAdb(
                            this.port,
                            AbortSignal.any([active, AbortSignal.timeout(4000)]),
                            `host-transport-id:${transport}:features`,
                        );
                        active.throwIfAborted();
                        if (!/^[\w,.-]{0,4096}$/.test(features))
                            throw Error("Invalid ADB features");
                        const revoke = new AbortController();
                        route = {
                            id: mount.target.id,
                            serial: mount.target.serial,
                            remote: false,
                            channel: "local:" + randomBytes(16).toString("hex"),
                            port: this.port,
                            revoke,
                            signal: AbortSignal.any([active, revoke.signal]),
                            transportId: transport,
                            features,
                            details: row
                                .filter(s => /^(usb|product|model|device):[\w.:/-]{1,96}$/.test(s))
                                .slice(0, 4)
                                .join(" "),
                        };
                        this.publish(mount, "waiting", route);
                    }
                    const current = route?.signal ?? active;
                    const result = await probe(this.port, transport, current);
                    current.throwIfAborted();
                    this.publish(
                        mount,
                        result.readiness,
                        route,
                        result.bootId,
                        result.readiness !== "waiting" && observed?.transport === transport
                            ? observed
                            : undefined,
                    );
                } else {
                    this.publish(mount, row?.[1] === "unauthorized" ? "unauthorized" : "offline");
                }
            } catch {
                this.publish(mount, "unavailable");
            }
            await delay(mount.status === "ready" ? 10000 : 3000, undefined, {
                signal: active,
            }).catch(() => {});
        }
    }

    feedback() {
        const reports = [];
        for (const [id, mount] of this.mounts) {
            if (mount.mounted && !mount.socket.destroyed)
                reports.push({
                    id,
                    bus: mount.bus,
                    status: mount.route?.signal.aborted ? "unavailable" : mount.status,
                    web: mount.route?.signal.aborted ? undefined : mount.tracker?.web,
                });
        }
        return JSON.stringify(reports) + "\n";
    }

    view(id: string, target?: { channel: string; transport: number }) {
        const mount = this.mounts.get(id);
        if (!mount?.mounted || mount.socket.destroyed) return;
        const online = mount.target.mode === "adb";
        // Never pair one enumeration's probe with another gateway transport.
        const route = mount.route;
        const stale =
            route && (route.signal.aborted || (target && target.channel !== route.channel));
        const local = route && !stale ? target : undefined;
        return {
            online,
            fastboot: !online,
            adb: online ? mount.target.serial : "",
            active: online && (!this.mixed || !!local),
            ...(local && { localTransport: local.transport }),
            status: !online ? "fastboot" : stale ? "unavailable" : mount.status,
            bootId: stale ? "" : (mount.bootId ?? ""),
        };
    }
}
