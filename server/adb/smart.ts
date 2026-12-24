import { createConnection, type Socket } from "node:net";
import { validateExtensions } from "../extensions.js";
import { FEATURES, serviceName } from "./bridge.js";

const TIMEOUT = 15_000;

export function sharedFeatures(features: string): string {
    const available = new Set(features.split(","));
    return FEATURES.filter(feature => available.has(feature)).join(",");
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

    function fail() {
        if (!socket.destroyed && !socket.writableEnded)
            socket.end("FAIL" + frame("ADB service unavailable")).destroySoon();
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
        // Supply OPEN's own terminator so serviceName never strips a smart socket byte.
        const open = Buffer.concat([service, Buffer.of(0)]);
        let rules: string[];
        try {
            rules = validateExtensions({ adb: [...extensions], fastboot: [] }).adb;
        } catch {
            return fail();
        }
        const allowed = () => serviceName(open, limit, allowFastboot(), rules);
        if (!allowed()) return fail();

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
