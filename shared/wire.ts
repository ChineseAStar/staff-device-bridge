import { createHash } from "node:crypto";
import type { TLSSocket } from "node:tls";

export const protocolVersion = 1;
export type Hello = {
    v: typeof protocolVersion;
    key: string;
    name: string;
    group?: string;
    persistent?: true;
    device: string | null;
    signature: string;
};
export type Attached = {
    id: string;
    online: boolean;
    fastboot?: boolean;
    status?: string;
    bootId?: string;
    model?: string;
};
// Fastboot uses its own signed channel name. Older clients see ADB offline.
export const fastbootPrefix = "fastboot:";
// Early v1 servers omit v from control updates.
export type Update = { v?: number; state: "pending" | "approved" | "revoked"; devices: Attached[] };
export const fingerprint = (data: Buffer) => createHash("sha256").update(data).digest("hex");
export function proof(
    socket: TLSSocket,
    name: string,
    device: string | null,
    group?: string,
    persistent = false,
) {
    // Only legacy sessions use the original context. Even an ungrouped persistent
    // client must fail verification on a server that only understands sessions.
    const fields =
        !persistent && group === undefined
            ? [name, device]
            : [name, device, group ?? null, persistent];
    const context = Buffer.from(JSON.stringify(fields));
    return socket.exportKeyingMaterial(32, `EXPORTER-staff-device-v${protocolVersion}`, context);
}
export function writeMessage(socket: TLSSocket, message: Hello | Update) {
    socket.write(JSON.stringify(message) + "\n");
}
// One signed header on a data socket. Only control sockets keep exchanging JSON.
export function messages(socket: TLSSocket, receive: (value: unknown) => void, once = false) {
    let buffer: Buffer = Buffer.alloc(0);
    function data(chunk: Buffer) {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length) {
            const pos = buffer.indexOf(10);
            const limit = once ? 8192 : 32768;
            if (pos > limit || (pos < 0 && buffer.length > limit)) {
                socket.destroy();
                return;
            }
            if (pos < 0) return;
            try {
                const message: unknown = JSON.parse(buffer.subarray(0, pos).toString());
                buffer = buffer.subarray(pos + 1);
                if (once) {
                    socket.pause();
                    socket.off("data", data);
                    if (buffer.length) socket.unshift(buffer);
                }
                receive(message);
            } catch {
                socket.destroy();
                return;
            }
            if (once || socket.destroyed) return;
        }
    }
    socket.on("data", data);
}
