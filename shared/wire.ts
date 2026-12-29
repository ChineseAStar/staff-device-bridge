import { createHash } from "node:crypto";
import type { Socket } from "node:net";

export const protocolVersion = 2;
export type Challenge = {
    v: typeof protocolVersion;
    challenge: string;
    adbControl?: typeof adbControl;
};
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
// Keep the old shared handshake for existing clients. The new one requires an
// explicit (possibly empty) offline list and understands scoped selections.
export const legacyAdbControl = "adb:control:1";
export const adbControl = "adb:control:2";
export const adbAccepted = "OKAY";
export type AdbTarget = {
    id: string;
    serial: string;
    remote: boolean;
    channel: string;
    details: string;
    features: string;
};
// Only current USB row annotations. No channel, host transport, features or route.
export type AdbOffline = Pick<AdbTarget, "id" | "serial" | "details">;
export function validOfflineDetails(value: unknown): value is string {
    if (typeof value !== "string" || value.length > 440) return false;
    const fields = value.split(" ");
    const usb = fields.find(s => s.startsWith("usb:"));
    return (
        !!usb &&
        /^usb:[1-9]\d{0,2}-[1-9]\d{0,2}(?:\.[1-9]\d{0,2}){0,6}$/.test(usb) &&
        usb
            .slice(4)
            .split(/[-.]/)
            .every(n => Number(n) <= 255) &&
        new Set(fields.map(s => s.split(":", 1)[0])).size === fields.length &&
        fields.every(s => s === usb || /^(product|model|device):[\w.:/-]{1,96}$/.test(s))
    );
}
// Qualifiers only narrow the current published rows; never use them as route keys.
export const qualifier =
    /^(?:usb:\d+-\d+(?:\.\d+)*|(?:product|device):[\w./-]{1,96}|model:\w{1,96})$/;
export function matchesQualifier(d: Pick<AdbTarget, "remote" | "details">, selector: string) {
    const prefix = selector.slice(0, selector.indexOf(":") + 1);
    if (prefix === "usb:" && d.remote) return false;
    const values = d.details.split(" ").filter(s => s.startsWith(prefix));
    if (values.length !== 1) return false;
    // AOSP qual_match sanitizes the observed model, not the supplied selector.
    if (prefix === "model:")
        return selector === prefix + values[0].slice(prefix.length).replace(/[^a-zA-Z0-9]/g, "_");
    return selector === values[0];
}
export type AdbPickRow = Pick<AdbTarget, "remote" | "details"> & { channel?: string };
export function matchesPick(row: AdbPickRow, scope: string) {
    if (scope === "any") return true;
    if (scope === "local" || scope === "usb") return scope === (row.remote ? "local" : "usb");
    return qualifier.test(scope) && matchesQualifier(row, scope);
}
// Sign the original candidate channels, never an instruction to pick an arbitrary
// phone. A scoped reply is four ASCII bytes and a zero-based candidate index.
export const adbPick = /^((?:adb:[a-f0-9]{32},){0,31}adb:[a-f0-9]{32}):([\w.:/-]{1,112})$/;
export const moreTargets = "AMBG";
export const noTarget = "MISS";
export function pickReply(
    code: typeof adbAccepted | typeof moreTargets | typeof noTarget,
    index = 0,
) {
    return Buffer.from(code + String.fromCharCode(index), "latin1");
}
export const usbChannel = /^usb:([0-9a-f-]{36}):(adb|fastboot):((?!00)[0-7][a-f0-9]{7})$/;
export const usbWebChannel = /^usb-web:([0-9a-f-]{36}):([0-9a-f]{32})$/;
export type UsbClosed = { id: string; bus: string };
export type UsbWebOpen = { id: string; bus: string; web: string; nonce: string };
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
    adbOffline?: AdbOffline[];
    usb?: UsbTarget[];
    usbFeedback?: true;
    usbClose?: 1;
    usbWeb?: 1;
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
