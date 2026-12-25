import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { usbReturnLabels } from "../shared/admin.js";
import { usbStatusLabels, type UsbStatus } from "../shared/checks.js";
import type { Devices } from "./devices.js";
import { writeMessage, type UsbTarget } from "../shared/wire.js";

interface Exporting extends UsbTarget {
    owner: string;
    bus: string;
    status?: UsbStatus;
    waiting?: { bytes: number; since: number };
    socket: Socket;
    ready: boolean;
    transport?: number;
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

// This is the lifetime of a single physical enumeration, not a saved assignment.
// While libusb is detached the host ADB tracker no longer reports an online transport.
export class UsbExports {
    private active = new Map<string, Exporting>();
    constructor(
        private devices: Devices,
        private changed: () => void,
    ) {}

    private unconfirmed = new Map<string, Exclude<keyof typeof usbReturnLabels, "pending">>();

    returnState(id: string) {
        const stream = this.active.get(id);
        if (stream?.mode === "adb" && stream.socket.destroyed) return "pending";
        return this.unconfirmed.get(id);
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
        return this.unconfirmed.has(id) && d?.state !== "fastboot";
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

    feedback(owner: string, line: string) {
        let reports;
        try {
            reports = JSON.parse(line);
        } catch {
            return false;
        }
        if (!Array.isArray(reports) || reports.length > 32) return false;
        let changed = false;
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
                    d.state === "unauthorized" ||
                    (d.adbRow &&
                        (d.adbRow.transport !== active.transport || d.adbRow.usb !== active.usb)))
            )
                return;
            return { id, serial, mode };
        }
        // Hand off the verified transport before Android changes USB configuration
        // again. Readiness belongs to the container's own ADB connection.
        if (this.hostShell(id)) return { id, serial: d.serial, mode: "adb" };
        // If a physical write failed, a new CNXN could be taken as part of
        // the previous command. Never use the unclaimed shortcut in that case.
        if (
            this.devices.online &&
            d.state === "offline" &&
            !d.adbRow &&
            this.unconfirmed.get(id) !== "interrupted" &&
            this.detected(d.serial)
        )
            return { id, serial: d.serial, mode: "adb" };
        if (d.state === "fastboot" && d.bootSerial && this.devices.fastboot && allowBoot)
            return { id, serial: d.bootSerial, mode: "fastboot" };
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
            d.transport &&
            d.transport === d.adbRow.transport &&
            d.inspection &&
            !d.inspection.signal.aborted &&
            d.readiness &&
            d.readiness !== "waiting"
        );
    }

    reconcile(allowed: (owner: string, id: string) => boolean) {
        for (const id of this.unconfirmed.keys()) {
            // A new export, Fastboot or an attach acknowledgement isn't proof
            // that a unique host ADB transport can run a Shell again.
            if (!this.devices.entries.has(id) || (!this.active.has(id) && this.hostShell(id)))
                this.unconfirmed.delete(id);
        }
        for (const stream of this.active.values()) {
            if (!allowed(stream.owner, stream.id)) {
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
        const stream: Exporting = {
            ...target,
            bus: busId,
            owner,
            socket,
            ready: false,
            transport: d.transport,
            usb: d.adbRow?.usb,
        };
        this.candidates.delete(serial);
        this.active.set(id, stream);
        const file = fileURLToPath(new URL("./assets/usb-export.py", import.meta.url));
        const child = spawn("python3", ["-I", "-u", file], {
            env: {
                ...process.env,
                ANDROID_SERIAL: undefined,
                ADB_SERVER_SOCKET: undefined,
                ANDROID_ADB_SERVER_ADDRESS: undefined,
            },
        });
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
            if (stream.ready) child.kill("SIGTERM");
            child.stdin.end(); // EOF releases the USB handle and reattaches just this transport.
            if (stream.ready && mode === "adb" && this.active.get(id) === stream) this.changed();
        });
        child.once("close", () => {
            clearTimeout(timeout);
            socket.destroy();
            // SIGKILL or a crash can prevent the helper reporting a short
            // write. Require an explicit safe boundary after every ADB stream.
            const failure =
                mode === "adb" && stream.ready && !line.includes("\nADB-IDLE\n")
                    ? "interrupted"
                    : /^adb restore not confirmed: (\w+)$/m.exec(line)?.[1];
            // A transport may have detached before READY, even if the helper
            // then vanished or the peer cancelled before we read its reply.
            if (mode === "adb" && (stream.transport || line.startsWith("READY\n") || failure)) {
                this.devices.recheckUsb(id);
                if (!this.unconfirmed.has(id)) this.unconfirmed.set(id, "unconfirmed");
            }
            this.active.delete(id);
            if (failure) {
                const reason =
                    failure === "busy" || failure === "detached" || failure === "interrupted"
                        ? failure
                        : "unconfirmed";
                this.unconfirmed.set(id, reason);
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
        child.stdin.write(
            JSON.stringify({
                serial,
                mode,
                aliases,
                busId,
                transport: stream.transport,
                usb: stream.usb,
                unclaimed: mode === "adb" && !d.transport,
                port: this.devices.port,
                adb: process.env.ADB_PATH,
            }) + "\n",
        );
    }
}
