import type { Socket } from "node:net";

// One operation per signed socket. The first byte selects Android Shell v2
// or the fixed scrcpy workflow; there is no raw ADB service/address field.
export const enum Packet {
    Shell = 1,
    Mirror,
    Input,
    Video,
    Error,
    Ping,
    Pong,
}
// Mirror only: a static screen can legitimately produce no new video packets.
export const mirrorPingMs = 8000;
export const videoLimit = 2 * 1024 * 1024;
export const jarLimit = 256 * 1024;
export const commandLimit = 4096;
export const outputLimit = 256 * 1024;

export function frame(type: Packet, ...parts: Buffer[]) {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(1 + parts.reduce((size, part) => size + part.length, 0));
    header[4] = type;
    return Buffer.concat([header, ...parts]);
}

// Bound allocations before reading a body. The next packet may have a much
// smaller limit (e.g. a touch event immediately after the scrcpy jar).
export function packets(
    socket: Socket,
    limit: () => number,
    receive: (type: Packet, body: Buffer) => void,
) {
    const header = Buffer.alloc(4);
    let part = header;
    let used = 0;
    socket.on("data", (chunk: Buffer) => {
        try {
            let offset = 0;
            while (offset < chunk.length && !socket.destroyed) {
                const n = chunk.copy(part, used, offset);
                offset += n;
                used += n;
                if (used !== part.length) break;
                used = 0;
                if (part === header) {
                    const size = header.readUInt32BE();
                    if (!size || size > limit() + 1) return socket.destroy();
                    part = Buffer.allocUnsafe(size);
                } else {
                    receive(part[0], part.subarray(1));
                    part = header;
                }
            }
        } catch {
            socket.destroy();
        }
    });
    socket.resume();
}
