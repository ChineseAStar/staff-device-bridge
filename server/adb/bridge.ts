import { createConnection, type Socket } from "node:net";
import { Packets } from "./packet.js";

export const FEATURES = [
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
const OKAY = Buffer.from("OKAY");
const TIMEOUT = 15_000;

export function serviceName(
    data: Buffer,
    limit: number,
    allowFastboot: boolean,
    extensions: readonly string[],
): Buffer | undefined {
    // OPEN adds one terminator. Only ABB uses embedded NULs to separate arguments.
    const bytes = data.at(-1) === 0 ? data.subarray(0, -1) : data;
    if (!bytes.length || bytes.length > limit) return;
    const name = bytes.toString("latin1"); // One-to-one: never mask high bits or re-encode the request.
    if (/^abb(?:_exec)?:[\w./-]+(?:\0|$)/.test(name)) return bytes;
    if (name.includes("\0")) return;
    if (extensions.includes(name)) return bytes;
    if (/^shell(?:,(?:v2|raw|pty|TERM=[\w.+-]*)){0,3}:/.test(name) || name.startsWith("exec:"))
        return bytes;
    if (allowFastboot && (name === "reboot:bootloader" || name === "reboot:fastboot")) return bytes;
    if (name === "reboot:" || /^localabstract:[a-zA-Z0-9._-]+$/.test(name)) return bytes;
    if (/^tcp:\d{1,5}$/.test(name) && Number(name.slice(4)) <= 65535) return bytes;
    if (/^(?:sync:|framebuffer:|track-jdwp|track-app|jdwp(?::\d+)?)$/.test(name)) return bytes;
}

function request(bytes: Buffer): Buffer {
    return Buffer.concat([Buffer.from(bytes.length.toString(16).padStart(4, "0")), bytes]);
}

interface Stream {
    adb: Socket;
    local: number; // Zero until both smart socket requests succeed.
    waiting: boolean;
    writing: boolean;
    closing: boolean;
}

export function bridge(
    socket: Socket,
    transportId: number,
    adbPort: number,
    features: string,
    allowFastboot = () => false,
    extensions: readonly string[] = [],
    contact?: () => void,
): void {
    if (
        !Number.isSafeInteger(transportId) ||
        transportId <= 0 ||
        !Number.isInteger(adbPort) ||
        adbPort < 1 ||
        adbPort > 65535
    ) {
        socket.destroy();
        return;
    }
    const select = request(Buffer.from(`host:transport-id:${transportId}`));
    const available = new Set(features.split(","));
    // Older transports have only 4096 bytes for OPEN including its terminator.
    const serviceLimit = available.has("shell_v2") ? 0xffff : 4095;
    const supported = FEATURES.filter(feature => available.has(feature));
    const banner = Buffer.from(`device::features=${supported.join(",")};\0`);
    const packets = new Packets(socket);
    const streams = new Map<number, Stream>();
    let nextId = 1;

    function pump(remote: number, stream: Stream) {
        const { adb, local } = stream;
        if (!local || stream.waiting || stream.closing || socket.writableNeedDrain || adb.destroyed)
            return;
        const data: Buffer | null = adb.read(Math.min(adb.readableLength, packets.maxPayload));
        if (!data) return;
        contact?.();
        stream.waiting = true;
        packets.send("WRTE", local, remote, data);
    }

    function open(remote: number, data: Buffer) {
        if (!remote || streams.has(remote)) return socket.destroy();
        const service = serviceName(data, serviceLimit, allowFastboot(), extensions);
        if (!service || streams.size >= 64) return packets.send("CLSE", 0, remote);

        const adb = createConnection({ host: "127.0.0.1", port: adbPort });
        const stream: Stream = { adb, local: 0, waiting: false, writing: false, closing: false };
        streams.set(remote, stream);
        adb.on("timeout", () => adb.destroy());
        adb.setTimeout(TIMEOUT);
        adb.on("error", () => adb.destroy());
        adb.on("close", () => {
            if (streams.get(remote) !== stream) return;
            streams.delete(remote);
            if (!stream.closing) packets.send("CLSE", stream.local, remote);
        });

        let selected = false;
        adb.write(select);
        adb.on("readable", () => {
            if (socket.destroyed || adb.destroyed || stream.closing) return;
            if (!stream.local) {
                const status: Buffer | null = adb.read(4);
                if (!status) return;
                if (!status.equals(OKAY)) return adb.destroy();
                if (!selected) {
                    if (adb.readableLength) return adb.destroy();
                    selected = true;
                    adb.write(request(service));
                    return;
                }
                contact?.();
                adb.setTimeout(0);
                if (nextId > 0xffffffff) return socket.destroy();
                stream.local = nextId++;
                packets.send("OKAY", stream.local, remote);
            }
            pump(remote, stream);
        });
    }

    socket.on("error", () => socket.destroy());
    socket.on("end", () => socket.destroy());
    socket.on("close", () => {
        for (const { adb } of streams.values()) adb.destroy();
        streams.clear();
    });
    socket.on("drain", () => {
        socket.resume();
        for (const [remote, stream] of streams) pump(remote, stream);
    });
    packets.listen(banner, (command, remote, local, data) => {
        if (command === "OPEN") {
            if (local) return packets.send("CLSE", 0, remote); // No delayed ACK window.
            return open(remote, data);
        }
        const stream = streams.get(remote);
        if (!stream || stream.local !== local || stream.closing) return;
        const { adb } = stream;
        if (command === "CLSE") {
            stream.closing = true;
            // The peer can send CLSE immediately after the final WRTE.
            if (stream.writing) adb.setTimeout(TIMEOUT).destroySoon();
            else adb.destroy();
        } else if (!local || adb.destroyed) {
            return;
        } else if (command === "OKAY") {
            stream.waiting = false;
            pump(remote, stream);
        } else if (command === "WRTE") {
            if (stream.writing) return adb.destroy();
            stream.writing = true;
            adb.write(data, error => {
                if (error || adb.destroyed || stream.closing) return;
                stream.writing = false;
                packets.send("OKAY", local, remote);
            });
        }
    });
}
