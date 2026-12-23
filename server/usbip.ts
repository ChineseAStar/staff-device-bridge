import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import type { Devices } from "./devices.js";
import { writeMessage, type UsbTarget } from "../shared/wire.js";

interface Exporting extends UsbTarget {
    owner: string;
    socket: Socket;
    ready: boolean;
}

// This is the lifetime of a single physical enumeration, not a saved assignment.
// While libusb is detached the host ADB tracker no longer reports an online transport.
export class UsbExports {
    private active = new Map<string, Exporting>();
    constructor(
        private devices: Devices,
        private changed: () => void,
    ) {}

    view(id: string) {
        const stream = this.active.get(id);
        return stream?.ready && !stream.socket.destroyed ? stream.mode : undefined;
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
                    d.transport ||
                    (d.bootSerial && d.bootSerial !== serial))
            )
                return;
            if (
                mode === "adb" &&
                (d.bootSerial || !this.devices.online || d.state === "unauthorized")
            )
                return;
            return { id, serial, mode };
        }
        // Android can replace a temporary USB configuration during boot. Leave
        // that enumeration with host ADB until sys.boot_completed is confirmed.
        if (
            d.state === "device" &&
            d.transport &&
            d.readiness &&
            !["waiting", "booting"].includes(d.readiness)
        )
            return { id, serial: d.serial, mode: "adb" };
        if (d.state === "fastboot" && d.bootSerial && this.devices.fastboot && allowBoot)
            return { id, serial: d.bootSerial, mode: "fastboot" };
    }

    reconcile(allowed: (owner: string, id: string) => boolean) {
        for (const stream of this.active.values()) {
            if (!allowed(stream.owner, stream.id)) stream.socket.destroy();
        }
    }

    open(owner: string, target: UsbTarget, busId: string, socket: Socket) {
        const { id, serial, mode } = target;
        const d = this.devices.entries.get(id)!;
        if (this.active.has(id) || !process.env.ADB_PATH) return socket.destroy();
        const stream: Exporting = { ...target, owner, socket, ready: false };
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
            if (stream.ready || socket.destroyed) {
                if (text.includes("adb restore not confirmed"))
                    console.warn(`USB/IP ${id.slice(0, 8)}: 本机 ADB 归还未确认，请检查该设备`);
                return;
            }
            line += text;
            if (!line.includes("\n") && line.length < 128) return;
            if (line.split("\n")[0] !== "READY") return fail();
            clearTimeout(timeout);
            stream.ready = true;
            writeMessage(socket, target);
            socket.pipe(child.stdin);
            socket.resume();
            this.changed();
        });
        child.stdout.pipe(socket);
        socket.once("close", () => {
            clearTimeout(timeout);
            if (stream.ready) child.kill("SIGTERM");
            child.stdin.end(); // EOF releases the USB handle and reattaches just this transport.
        });
        child.once("close", () => {
            clearTimeout(timeout);
            socket.destroy();
            this.active.delete(id);
            if (!stream.ready) {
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
                transport: d.transport,
                port: this.devices.port,
                adb: process.env.ADB_PATH,
            }) + "\n",
        );
    }
}
