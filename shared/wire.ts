import { createHash } from "node:crypto";
import type { Socket } from "node:net";

export const protocolVersion = 2;
export type Challenge = { v: typeof protocolVersion; challenge: string };
export type Hello = {
    v: typeof protocolVersion;
    key: string;
    name: string;
    group?: string;
    device: string;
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
// The local ADB gateway never chooses a host transport. A channel is valid only
// for one uninterrupted assignment and enumeration on this specific lease.
export const adbControl = "adb:control:1";
export const adbAccepted = "OKAY";
export type AdbTarget = {
    id: string;
    serial: string;
    remote: boolean;
    channel: string;
    details: string;
    features: string;
};
export const usbChannel = /^usb:([0-9a-f-]{36}):(adb|fastboot):((?!00)[0-7][a-f0-9]{7})$/;
export const usbControl = "usb:control";
export const mixedControl = "mixed:control:1";
export type UsbMode = "adb" | "fastboot";
export type UsbTarget = { id: string; serial: string; mode: UsbMode };
// Fastboot uses its own signed channel name.
export const fastbootPrefix = "fastboot:";
export type Update = {
    v: number;
    state: "pending" | "approved" | "revoked";
    devices: Attached[];
    adb?: AdbTarget[];
    usb?: UsbTarget[];
    usbFeedback?: true;
    // Mixed control only: the full assignment, not just currently exportable targets.
    usbDevices?: string[];
};
export const fingerprint = (data: Buffer) => createHash("sha256").update(data).digest("hex");
// One random challenge per TCP connection. Sign the complete request, including
// the target channel, so a control signature cannot be reused to open a device.
export function proof(challenge: string, hello: Omit<Hello, "signature">) {
    const { v, key, name, device, group } = hello;
    return Buffer.from(
        JSON.stringify(["staff-device", v, challenge, key, name, device, group ?? null]),
    );
}
export function writeMessage(socket: Socket, message: Challenge | Hello | Update | UsbTarget) {
    socket.write(JSON.stringify(message) + "\n");
}
// One signed header on a data socket. Only control sockets keep exchanging JSON.
export function messages(socket: Socket, receive: (value: unknown) => void, once = false) {
    let buffer: Buffer = Buffer.alloc(0);
    function data(chunk: Buffer) {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length) {
            const pos = buffer.indexOf(10);
            const limit = once ? 8192 : 65536;
            if (pos > limit || (pos < 0 && buffer.length > limit)) {
                socket.destroy(Error("Bridge message too large"));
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
                socket.destroy(Error("Invalid bridge message"));
                return;
            }
            if (once || socket.destroyed) return;
        }
    }
    socket.on("data", data);
}
