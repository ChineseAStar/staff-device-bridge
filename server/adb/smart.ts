import { createConnection, type Socket } from "node:net";
import { validateExtensions } from "../extensions.js";

const TIMEOUT = 15_000;
const FEATURES = [
    "shell_v2",
    "cmd",
    "abb",
    "abb_exec",
    "apex",
    "track_app",
    "stat_v2",
    "ls_v2",
    "fixed_push_mkdir",
    "fixed_push_symlink_timestamp",
    "sendrecv_v2",
    "sendrecv_v2_brotli",
    "sendrecv_v2_lz4",
    "sendrecv_v2_zstd",
    "sendrecv_v2_dry_run_send",
];

export function sharedFeatures(features: string): string {
    const available = new Set(features.split(","));
    return FEATURES.filter(feature => available.has(feature)).join(",");
}

function allowedService(name: string, allowFastboot: boolean, extensions: readonly string[]) {
    // Only ABB uses embedded NULs to separate arguments.
    if (/^abb(?:_exec)?:[\w./-]+(?:\0|$)/.test(name)) return true;
    if (name.includes("\0")) return false;
    if (extensions.includes(name)) return true;
    if (/^shell(?:,(?:v2|raw|pty|TERM=[\w.+-]*)){0,3}:/.test(name) || name.startsWith("exec:"))
        return true;
    if (allowFastboot && (name === "reboot:bootloader" || name === "reboot:fastboot")) return true;
    if (name === "reboot:" || /^localabstract:[a-zA-Z0-9._-]+$/.test(name)) return true;
    if (/^tcp:\d{1,5}$/.test(name) && Number(name.slice(4)) <= 65535) return true;
    if (/^(?:sync:|framebuffer:|track-jdwp|track-app|jdwp(?::\d+)?)$/.test(name)) return true;
    return false;
}

function frame(text: string) {
    return Buffer.byteLength(text).toString(16).padStart(4, "0") + text;
}

// Sessions has already authenticated the peer and pinned this socket to one transport.
export function serveAdbService(
    socket: Socket,
    transportId: number,
    adbPort: number,
    features: string,
    allowFastboot: () => boolean,
    extensions: readonly string[],
    contact?: () => void,
): void {
    if (
        socket.destroyed ||
        !Number.isSafeInteger(transportId) ||
        transportId <= 0 ||
        !Number.isInteger(adbPort) ||
        adbPort < 1 ||
        adbPort > 65535
    ) {
        socket.destroy();
        return;
    }

    const limit = features.split(",").includes("shell_v2") ? 0xffff : 4095;
    const timeout = setTimeout(() => socket.destroy(), TIMEOUT);
    socket.once("close", () => clearTimeout(timeout));
    socket.on("error", () => socket.destroy());
    socket.once("end", () => socket.destroy());
    let header: Buffer | null = null;
    let length = 0;
    socket.on("readable", receive);

    function reject(reason: string) {
        if (!socket.destroyed && !socket.writableEnded)
            socket.end("FAIL" + frame(reason)).destroySoon();
    }
    function fail() {
        reject("ADB service unavailable");
    }

    function receive() {
        if (socket.destroyed || socket.writableEnded) return;
        if (!header) {
            header = socket.read(4);
            if (!header) return;
            const hex = header.toString("latin1");
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) return fail();
            length = Number.parseInt(hex, 16);
            if (!length || length > limit) return fail();
        }
        const service: Buffer | null = socket.read(length);
        if (!service) return;
        socket.off("readable", receive);
        if (service.length !== length || socket.readableLength) return fail();
        forward(header, service);
    }

    function forward(header: Buffer, service: Buffer) {
        // One-to-one mapping for validation; forward only the original bytes.
        const name = service.toString("latin1");
        let rules: string[];
        try {
            rules = validateExtensions({ adb: [...extensions], fastboot: [] }).adb;
        } catch {
            return fail();
        }
        const allowed = () => allowedService(name, allowFastboot(), rules);
        if (!allowed()) {
            // Distinguish gateway policy from a device failure. Never echo a
            // service name: some requests contain commands or arguments.
            if (/^(?:tcpip|usb):/.test(name))
                return reject("Staff shared ADB: switching the device adbd listener is disabled");
            if (name.startsWith("reverse:"))
                return reject("Staff shared ADB: reverse is not supported");
            if (/^(?:vendor|odm|oem)(?:[._-][\w.-]+)?:/.test(name))
                return reject(
                    "Staff shared ADB: vendor service not approved for this client and device",
                );
            return reject("Staff shared ADB: device service unsupported or not authorized");
        }

        // No pipelining: even after selection, ADB is still parsing privileged requests
        // until the device service itself replies OKAY.
        socket.once("data", fail);
        socket.resume();
        const adb = createConnection({ host: "127.0.0.1", port: adbPort });
        socket.once("close", () => adb.destroy());
        adb.on("error", () => adb.destroy());
        adb.once("close", fail);
        adb.write(frame(`host:transport-id:${transportId}`));
        let selected = false;
        adb.on("readable", function reply() {
            if (socket.destroyed || socket.writableEnded || adb.destroyed) return;
            if (socket.readableLength) return fail();
            const status: Buffer | null = adb.read(4);
            if (!status) return;
            const code = status.toString("latin1");
            if (!selected) {
                if (code !== "OKAY" || adb.readableLength || !allowed()) return fail();
                selected = true;
                adb.write(Buffer.concat([header, service]));
                return;
            }
            if (code !== "OKAY" && code !== "FAIL") return fail();
            adb.off("readable", reply);
            adb.off("close", fail);
            adb.once("close", () => socket.destroySoon());
            socket.off("data", fail);
            socket.write(status);
            adb.pipe(socket);
            if (code === "FAIL") return; // Only relay the failure; never reopen request input.

            clearTimeout(timeout);
            socket.pipe(adb);
            contact?.();
            if (contact) adb.on("data", () => contact());
        });
    }
}
