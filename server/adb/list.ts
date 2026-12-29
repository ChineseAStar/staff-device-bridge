import { createConnection } from "node:net";

export class AdbListTimeout extends Error {}

// The raw list includes detached and transitional transports. A tracker can be
// quiet indefinitely, but a missing first list or a torn frame must expire.
export async function adbList(port: number, signal: AbortSignal, update?: (list: string) => void) {
    signal.throwIfAborted();
    const socket = createConnection({ host: "127.0.0.1", port, signal });
    const deadline = () =>
        setTimeout(() => socket.destroy(new AdbListTimeout("ADB list timed out")), 4000);
    let timeout: NodeJS.Timeout | undefined = deadline();
    let accepted = false;
    let buffer = Buffer.alloc(0);
    try {
        socket.write(update ? "0014host:track-devices-l" : "000ehost:devices-l");
        for await (const chunk of socket) {
            signal.throwIfAborted();
            buffer = Buffer.concat([buffer, chunk]);
            while (buffer.length >= 4) {
                const header = buffer.toString("latin1", 0, 4);
                if (!accepted) {
                    if (header !== "OKAY") throw Error("ADB list unavailable");
                    accepted = true;
                    buffer = buffer.subarray(4);
                    continue;
                }
                if (!/^[0-9a-f]{4}$/i.test(header)) throw Error("Invalid ADB list length");
                const end = 4 + parseInt(header, 16);
                if (buffer.length < end) break;
                const list = buffer.toString("utf8", 4, end);
                if (!update) {
                    if (buffer.length !== end) throw Error("Unexpected ADB list data");
                    return list;
                }
                clearTimeout(timeout);
                timeout = undefined;
                buffer = buffer.subarray(end);
                update(list);
                signal.throwIfAborted();
            }
            if (buffer.length) timeout ??= deadline();
        }
        throw Error("ADB list closed");
    } finally {
        clearTimeout(timeout);
        socket.destroy();
    }
}
