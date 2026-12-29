import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, renameSync, type Stats, unlinkSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { usbReturnLabels } from "../shared/admin.js";
import { usbStatusLabels, type UsbStatus } from "../shared/checks.js";
import type { inhibitAutomount } from "./automount.js";
import type { Devices } from "./devices.js";
import { writeMessage, type UsbTarget } from "../shared/wire.js";

import type { UsbWebRoute } from "./usb-web.js";

interface Exporting extends UsbTarget {
    web?: UsbWebRoute & { owner: string; revoke: AbortController };
    owner: string;
    bus: string;
    status?: UsbStatus;
    waiting?: { bytes: number; since: number };
    socket: Socket;
    ready: boolean;
    transport?: number;
    shadow?: number;
    usb?: string;
}

// The Linux libusb devpath is a bus and a chain of up to seven port numbers.
// It pins this handoff only; a later enumeration may use a different path.
function usbPath(path?: string) {
    return (
        !!path &&
        /^[1-9]\d{0,2}-[1-9]\d{0,2}(?:\.[1-9]\d{0,2}){0,6}$/.test(path) &&
        path.split(/[-.]/).every(n => Number(n) <= 255)
    );
}

// Discovery is only a hint for existing grants. The exporter rechecks the full
// alias set, descriptors and USB node before and after claiming the interface.
async function adbInterfaces() {
    const root = "/sys/bus/usb/devices";
    const found = new Set<string>();
    for (const name of await readdir(root)) {
        const split = name.indexOf(":");
        if (split < 0) continue;
        try {
            const info = await readFile(`${root}/${name}/uevent`, "utf8");
            if (!/^INTERFACE=255\/66\/1$/m.test(info) || /^DRIVER=/m.test(info)) continue;
            const serial = await readFile(`${root}/${name.slice(0, split)}/serial`, "utf8");
            found.add(serial.replace(/\n$/, ""));
        } catch {
            /* USB enumeration changed while reading. */
        }
    }
    return found;
}

// A grant can be revoked and the same phone registered under a new device ID.
// Never persist the owner, transport, USB path or permission to attach.
function markerKey(serial: string) {
    return `usb-${createHash("sha256").update(serial).digest("hex")}`;
}

function isMarker(file: Stats) {
    return file.isFile() && file.size === 0 && file.nlink === 1;
}

type Warning = Exclude<keyof typeof usbReturnLabels, "pending">;

export class UsbExports {
    // Only live streams are tied to a particular enumeration. Track handback
    // by Android identity, including phones which have not reappeared yet.
    private active = new Map<string, Exporting>();
    private readonly unconfirmed = new Map<string, Warning>();
    private readonly settling = new Map<string, ReturnType<typeof inhibitAutomount>>();
    private readonly guardRetry = new Set<string>();
    private readonly storageBackoff = new Set<string>();

    constructor(
        private devices: Devices,
        private home: string,
        private changed: () => void,
        private readonly guard?: typeof inhibitAutomount,
    ) {
        for (const name of readdirSync(home)) {
            const match = /^(usb-[a-f0-9]{64})\.(pending|returning)$/.exec(name);
            if (!match) continue;
            const [, key, state] = match;
            // A retry may leave both files. Never downgrade a possible partial write.
            if (state === "pending") this.unconfirmed.set(key, "interrupted");
            else if (!this.unconfirmed.has(key)) this.unconfirmed.set(key, "unconfirmed");
        }
    }

    private finishMarker(name: string, moveTo?: string) {
        const path = join(this.home, name);
        try {
            if (!isMarker(lstatSync(path))) return false;
            if (moveTo) {
                const dest = join(this.home, moveTo);
                const prior = lstatSync(dest, { throwIfNoEntry: false });
                if (prior && !isMarker(prior)) return false;
                renameSync(path, dest);
            } else unlinkSync(path);
            return true;
        } catch (error) {
            return !moveTo && (error as NodeJS.ErrnoException).code === "ENOENT";
        }
    }

    returnState(id: string) {
        const stream = this.active.get(id);
        if (stream?.mode === "adb" && stream.socket.destroyed) return "pending";
        if (!this.unconfirmed.size) return;
        const d = this.devices.entries.get(id);
        if (d && !d.remote) return this.unconfirmed.get(markerKey(d.serial));
    }

    // The control lease can end before READY, or before the exporter releases the
    // interface. Keep all paths to that phone closed until the helper exits.
    blocksHost(id: string) {
        if (this.active.has(id)) return true;
        const d = this.devices.entries.get(id);
        if (d?.remote && d.hardware) {
            for (const key of this.active.keys()) {
                if (this.devices.entries.get(key)?.hardware === d.hardware) return true;
            }
        }
        // After release only the exported ADB path needs a fresh host Shell.
        // A retained Android warning must not disable a verified Fastboot transport.
        return d?.state !== "fastboot" && !!this.returnState(id);
    }

    private candidates = new Set<string>();
    private scanAt = 0;

    // Only scan while an approved, online owner is missing a phone. Give the
    // normal host hotplug path first chance, including after a server restart.
    private detected(serial: string) {
        if (Date.now() >= this.scanAt) {
            this.scanAt = Infinity;
            setTimeout(async () => {
                const found = await adbInterfaces().catch(() => new Set<string>());
                const added = [...found].some(value => !this.candidates.has(value));
                this.candidates = found;
                this.scanAt = Date.now() + 2000;
                if (added) this.changed();
            }, 1000).unref();
        }
        return this.candidates.has(serial);
    }

    view(id: string) {
        const stream = this.active.get(id);
        return stream?.ready && !stream.socket.destroyed ? stream.mode : undefined;
    }

    status(id: string) {
        if (this.view(id)) return this.active.get(id)?.status;
    }

    webRoute(id: string) {
        const stream = this.active.get(id);
        if (stream?.ready && stream.mode === "adb" && !stream.socket.destroyed) return stream.web;
    }

    private webFeedback(stream: Exporting, web?: string) {
        if (stream.web?.web === web) return false;
        stream.web?.revoke.abort();
        stream.web = undefined;
        if (web) {
            const { id, bus, owner } = stream;
            const revoke = new AbortController();
            stream.web = {
                id,
                bus,
                owner,
                web,
                generation: randomUUID(),
                signal: revoke.signal,
                revoke,
            };
        }
        return true;
    }

    feedback(owner: string, line: string) {
        let reports;
        try {
            reports = JSON.parse(line);
        } catch {
            return false;
        }
        if (!Array.isArray(reports)) {
            // Only an explicit close on the current control lease retires an
            // export. Missing rows in a snapshot do not prove a data socket died.
            const closed = reports?.usbClosed;
            if (
                typeof closed?.id !== "string" ||
                typeof closed.bus !== "string" ||
                !/^[0-9a-f-]{36}$/.test(closed.id) ||
                !/^(?!00)[0-7][a-f0-9]{7}$/.test(closed.bus)
            )
                return false;
            const stream = this.active.get(closed.id);
            if (stream?.owner === owner && stream.bus === closed.bus && !stream.socket.destroyed) {
                this.webFeedback(stream);
                stream.socket.destroy();
                this.changed();
            }
            return true;
        }
        if (reports.length > 32) return false;
        let changed = false;
        const seen = new Set<string>();
        for (const item of reports) {
            if (typeof item?.status !== "string" || !Object.hasOwn(usbStatusLabels, item.status))
                return false;
            const stream = this.active.get(item.id);
            // A delayed heartbeat must not mark a later enumeration or another owner ready.
            if (
                !stream?.ready ||
                stream.owner !== owner ||
                stream.bus !== item.bus ||
                stream.socket.destroyed
            )
                continue;
            if (stream.mode === "fastboot" && item.status !== "mounted") return false;
            if (seen.has(stream.id)) return false;
            seen.add(stream.id);
            if (
                item.web !== undefined &&
                (stream.mode !== "adb" ||
                    typeof item.web !== "string" ||
                    !/^[0-9a-f]{24}$/.test(item.web) ||
                    !["booting", "package", "locked", "unconfirmed", "ready"].includes(item.status))
            )
                return false;
            if (this.webFeedback(stream, item.web)) changed = true;
            if (stream.status !== item.status) {
                // The first CNXN response can be lost before a Shell ever ran.
                // Don't time out a user deciding an authorization prompt.
                stream.waiting =
                    item.status === "offline" || item.status === "waiting"
                        ? {
                              bytes: stream.socket.bytesRead + stream.socket.bytesWritten,
                              since: performance.now(),
                          }
                        : undefined;
                stream.status = item.status;
                changed = true;
            }
        }
        // Feedback is a complete snapshot. Disappearing mounts immediately
        // lose web access, even before we observe the USB data socket close.
        for (const stream of this.active.values()) {
            if (stream.owner === owner && !seen.has(stream.id) && this.webFeedback(stream))
                changed = true;
        }
        if (changed) this.changed();
        return true;
    }

    target(owner: string, id: string, allowBoot: boolean): UsbTarget | undefined {
        const d = this.devices.entries.get(id);
        if (
            !d ||
            d.remote ||
            d.paused ||
            !d.hardware ||
            d.hardware !== d.serial ||
            d.state === "changed" ||
            d.state === "conflict"
        )
            return;
        const active = this.active.get(id);
        if (active) {
            if (active.owner !== owner || active.socket.destroyed) return;
            const { mode, serial } = active;
            if (
                mode === "fastboot" &&
                (!allowBoot ||
                    !this.devices.fastboot ||
                    d.adbRow ||
                    (d.bootSerial && d.bootSerial !== serial))
            )
                return;
            // The helper still owns and checks the physical interface if the host
            // tracker disconnects. A replacement transport needs a fresh handoff.
            if (
                mode === "adb" &&
                (d.bootSerial ||
                    (!active.ready && !this.devices.online) ||
                    active.shadow !== d.adbRow?.shadow ||
                    (active.shadow !== undefined &&
                        (!this.devices.online || d.state === "checking")) ||
                    d.state === "unauthorized" ||
                    (d.adbRow &&
                        (d.adbRow.transport !== active.transport || d.adbRow.usb !== active.usb)))
            )
                return;
            return { id, serial, mode };
        }
        if (this.guardRetry.has(id)) return;
        if (d.state === "fastboot" && d.bootSerial && this.devices.fastboot && allowBoot)
            return { id, serial: d.bootSerial, mode: "fastboot" };
        // If a physical write failed, a new CNXN could be taken as part of
        // the previous command. Never use the unclaimed shortcut in that case.
        const warning = this.returnState(id);
        if (warning === "interrupted" || warning === "storage") return;
        // Readiness belongs to the container's own ADB connection.
        if (
            (this.hostShell(id) && (!this.guard || !this.settling.has(markerKey(d.serial)))) ||
            (this.devices.online && d.state === "offline" && !d.adbRow && this.detected(d.serial))
        )
            return { id, serial: d.serial, mode: "adb" };
    }

    private hostShell(id: string) {
        const d = this.devices.entries.get(id);
        return (
            this.devices.online &&
            d?.state === "device" &&
            !d.remote &&
            d.hardware === d.serial &&
            d.adbRow?.serial === d.serial &&
            d.adbRow.state === "device" &&
            usbPath(d.adbRow.usb) &&
            (!d.adbRow.shadow || d.enumeration) &&
            d.transport &&
            d.transport === d.adbRow.transport &&
            d.inspection &&
            !d.inspection.signal.aborted &&
            d.readiness &&
            d.readiness !== "waiting"
        );
    }

    reconcile(allowed: (owner: string, id: string) => boolean) {
        // A Fastboot connection or an attach acknowledgement isn't proof that
        // a unique host ADB transport can run a Shell again.
        if (this.unconfirmed.size) {
            for (const d of this.devices.entries.values()) {
                if (this.active.has(d.id) || d.remote) continue;
                const key = markerKey(d.serial);
                const reason = this.unconfirmed.get(key);
                if (!reason || this.storageBackoff.has(key)) continue;
                const guard = this.settling.get(key);
                if (!this.hostShell(d.id)) {
                    guard?.reset();
                    continue;
                }
                if (
                    guard &&
                    !guard.stable(
                        this.devices.port,
                        d.transport!,
                        d.inspection!.signal,
                        this.changed,
                    )
                )
                    continue;
                // If both exist, retain the stronger write guard until cleanup succeeds.
                if (
                    !this.finishMarker(`${key}.returning`) ||
                    ((reason === "interrupted" || reason === "storage") &&
                        !this.finishMarker(`${key}.pending`))
                ) {
                    this.unconfirmed.set(key, "storage");
                    continue;
                }
                this.unconfirmed.delete(key);
                guard?.finish();
                this.settling.delete(key);
            }
        }
        for (const stream of this.active.values()) {
            if (!allowed(stream.owner, stream.id)) {
                this.webFeedback(stream);
                stream.socket.destroy();
                continue;
            }
            // A single TCP stream can silently stall while the control lease stays up.
            // Allow extra time for initial discovery. Any traffic restarts the clock.
            if (!stream.waiting) continue;
            const bytes = stream.socket.bytesRead + stream.socket.bytesWritten;
            if (bytes !== stream.waiting.bytes) {
                stream.waiting = { bytes, since: performance.now() };
            } else if (
                performance.now() - stream.waiting.since >=
                (stream.status === "offline" ? 25000 : 15000)
            ) {
                console.warn(
                    `USB/IP ${stream.id.slice(0, 8)}: ADB 无响应且数据停滞，重新挂载该设备`,
                );
                stream.socket.destroy();
            }
        }
    }

    open(owner: string, target: UsbTarget, busId: string, socket: Socket) {
        const { id, serial, mode } = target;
        const d = this.devices.entries.get(id)!;
        if (this.active.has(id) || (d.transport && !process.env.ADB_PATH)) return socket.destroy();
        // Record before spawning: after a hard stop there may be no close
        // handler, and the helper may already have written part of a packet.
        const key = mode === "adb" ? markerKey(serial) : undefined;
        if (key) {
            try {
                writeFileSync(join(this.home, `${key}.pending`), "", {
                    flag: "wx",
                    mode: 0o600,
                    flush: true,
                });
            } catch {
                console.warn("无法创建 USB 交接记录，已取消本次导出，请检查配置目录");
                socket.destroy();
                // A flush or close failure can leave the exclusive file behind.
                // Only a fresh host Shell may retire it, just as after restart.
                try {
                    if (!lstatSync(join(this.home, `${key}.pending`), { throwIfNoEntry: false }))
                        return;
                } catch {
                    // An unreadable marker is not an absent marker.
                }
                // A successful Shell and unlink can otherwise trigger immediate
                // re-export in a loop on a filesystem that keeps failing flush.
                this.unconfirmed.set(key, "storage");
                this.storageBackoff.add(key);
                setTimeout(() => this.storageBackoff.delete(key), 5000).unref();
                this.devices.recheckUsb(id);
                this.changed();
                return;
            }
        }
        const stream: Exporting = {
            ...target,
            bus: busId,
            owner,
            socket,
            ready: false,
            transport: d.transport,
            shadow: d.adbRow?.shadow,
            usb: d.adbRow?.usb,
        };
        this.candidates.delete(serial);
        this.active.set(id, stream);
        const file = fileURLToPath(new URL("./assets/usb-export.py", import.meta.url));
        const child = spawn(this.guard ? "/usr/bin/python3" : "python3", ["-I", "-u", file], {
            ...(this.guard && { stdio: ["pipe", "pipe", "pipe", "pipe"] as const }),
            env: {
                ...process.env,
                ANDROID_SERIAL: undefined,
                ADB_SERVER_SOCKET: undefined,
                ANDROID_ADB_SERVER_ADDRESS: undefined,
            },
        });
        const guardFailed = () => {
            console.warn(
                "GNOME 自动挂载保护不可用，停止本次 USB 交接，请检查活动桌面、会话总线和 python3-dbus",
            );
            this.guardRetry.add(id);
            setTimeout(() => this.guardRetry.delete(id), 15000).unref();
            socket.destroy();
            this.changed();
        };
        const control = this.guard && child.stdio?.[3];
        const guard = control && this.guard?.(control as Duplex, guardFailed);
        let invalid = false;
        let attaching = false;
        let proto = false;
        if (stream.transport) {
            // A tracker contradiction vetoes attach even after a data FIN.
            // Closing the socket for an ordinary release does not revoke it.
            this.devices.beginHandoff(
                id,
                () => {
                    if (!invalid) child.kill("SIGUSR2");
                    invalid = true;
                    this.webFeedback(stream);
                    socket.destroy();
                },
                () => attaching,
            );
        }
        const timeout = setTimeout(() => socket.destroy(), 15000);
        const fail = () => socket.destroy();
        child.on("error", fail);
        child.stdin.on("error", fail);
        child.stdout.on("error", fail);
        child.stderr.setEncoding("utf8");
        let line = "";
        child.stderr.on("data", text => {
            // stderr can split a line across reads or deliver the final error with READY.
            line = (line + text).slice(0, 256);
            // stderr stays independent of USB data backpressure. Neither a
            // socket FIN nor ADB-IDLE means our helper started an attach.
            if (mode === "adb") {
                const notice = /(?:^|\n)ADB-ATTACH(-PROTO)?\n/.exec(line);
                if (
                    !attaching &&
                    !invalid &&
                    stream.transport &&
                    notice &&
                    (!notice[1] || !stream.shadow)
                ) {
                    // The tracker and stderr are independently scheduled. The
                    // exporter must not cause an auth event before this point.
                    proto = !!notice[1];
                    attaching = true;
                    child.kill("SIGUSR1");
                }
                if (attaching || line.includes("\nADB-IDLE\n")) {
                    this.webFeedback(stream);
                    socket.destroy();
                    return;
                }
            }
            if (stream.ready || socket.destroyed) return;
            if (!line.includes("\n") && line.length < 128) return;
            if (line.split("\n")[0] !== "READY") return fail();
            clearTimeout(timeout);
            stream.ready = true;
            writeMessage(socket, target);
            socket.pipe(child.stdin);
            socket.resume();
            this.changed();
        });
        // pipe() may just half-close the TCP connection. Stop publishing
        // stale USB readiness as soon as the exporter starts handback.
        if (mode === "adb") child.stdout.once("end", () => socket.destroy());
        child.stdout.pipe(socket);
        socket.once("close", () => {
            clearTimeout(timeout);
            this.webFeedback(stream);
            if (stream.ready) child.kill("SIGTERM");
            child.stdin.end(); // EOF releases the USB handle and reattaches just this transport.
            if (stream.ready && mode === "adb" && this.active.get(id) === stream) this.changed();
        });
        child.once("close", code => {
            clearTimeout(timeout);
            socket.destroy();
            // SIGKILL or a crash can prevent the helper reporting a short
            // write. Require an explicit safe boundary after every ADB stream.
            let failure =
                mode === "adb" && stream.ready && !line.includes("\nADB-IDLE\n")
                    ? "interrupted"
                    : /^adb restore not confirmed: (\w+)$/m.exec(line)?.[1];
            // A transport may have detached before READY, even if the helper
            // then vanished or the peer cancelled before we read its reply.
            const recheck = stream.transport || line.startsWith("READY\n") || failure;
            if (key && failure !== "interrupted") {
                // A safe write frees the next export's .pending slot, but isn't a
                // host return. An unclaimed failure before READY leaves any prior
                // .returning intact and only retires this attempt's .pending.
                const next = recheck ? `${key}.returning` : undefined;
                if (!this.finishMarker(`${key}.pending`, next)) failure = "storage";
            }
            if (key && (recheck || failure)) {
                // Only the helper's explicit ACK diagnosis permits later list
                // checks. Never retry attach or clear a warning based on the ACK.
                let check: "once" | "acknowledged" | undefined;
                if (!invalid) {
                    if (!failure && (code === 0 || attaching)) check = "once";
                    if (attaching && failure === "acknowledged") check = "acknowledged";
                }
                this.devices.recheckUsb(id, check, proto);
                // A retry that reached handback supersedes an earlier busy or
                // detached warning. The marker still blocks sharing until Shell.
                if (!failure) this.unconfirmed.set(key, "unconfirmed");
            }
            if (guard) {
                if (key && (recheck || failure)) {
                    // When an unclaimed retry actually reached READY, its own
                    // verified inhibitor has taken over protection for this phone.
                    const prior = this.settling.get(key);
                    prior?.reset();
                    if (stream.ready) prior?.finish();
                    this.settling.set(key, guard);
                    guard.returning();
                } else {
                    // No Android return to verify (e.g. Fastboot). Cover the
                    // immediate post-release desktop hotplug window only.
                    setTimeout(guard.finish, 5000).unref();
                }
            }
            this.active.delete(id);
            if (key && failure) {
                const reason =
                    failure === "acknowledged" ||
                    failure === "busy" ||
                    failure === "detached" ||
                    failure === "interrupted" ||
                    failure === "storage"
                        ? failure
                        : "unconfirmed";
                this.unconfirmed.set(key, reason);
                console.warn(`USB/IP ${id.slice(0, 8)}: ${usbReturnLabels[reason]}`);
            } else if (!stream.ready) {
                const reason = line.split("\n")[0];
                const hint = /^[a-zA-Z0-9 ]{1,64}$/.test(reason)
                    ? reason
                    : "请检查设备权限、Python 和 ADB libusb 后端";
                console.warn(`USB/IP ${id.slice(0, 8)}: 接口交接失败，${hint}`);
            }
            this.changed();
        });
        const aliases = [
            ...new Set([
                d.serial,
                ...Object.values(this.devices.profiles.get(d.serial)?.modes ?? {}),
            ]),
        ];
        if (this.guard && !guard) {
            // No control pipe (e.g. a failed spawn): never send a configuration.
            guardFailed();
            return;
        }
        child.stdin.write(
            JSON.stringify({
                serial,
                mode,
                aliases,
                busId,
                transport: stream.transport,
                shadow: stream.shadow,
                enumeration: stream.shadow ? d.enumeration : undefined,
                usb: stream.usb,
                unclaimed: mode === "adb" && !d.transport,
                port: this.devices.port,
                adb: process.env.ADB_PATH,
                automount: this.guard ? true : undefined,
            }) + "\n",
        );
    }
}
