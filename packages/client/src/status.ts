import { createConnection, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { heartbeat } from "../../../shared/adb-checks.js";
import { portNumber } from "../../../shared/adb.js";
import type { Attached } from "../../../shared/wire.js";

export const usage = `Usage: staff-device-client [-d] --server HOST[:PORT] [--name NAME] [--group GROUP | --usbip | --usb-host | --mixed] [--adb-port PORT]
       staff-device-client usb-receiver --server HOST[:PORT] --slot NAME --uid UID
       staff-device-client logs [--adb-port PORT]
       staff-device-client stop [--adb-port PORT]
       staff-device-client status [--device ID|SERIAL] [--json] [--adb-port PORT]
       staff-device-client wait-ready [--timeout 180] [--device ID|SERIAL] [--after-boot OLD_BOOT_ID] [--json] [--adb-port PORT]

  -d, --daemon          Start in background; logs shows the last 50 background log lines
  --server HOST[:PORT]  Device service, default port 9528. Use a reachable address, not 0.0.0.0.
  --name NAME           Display label only (default: hostname). Never selects a group.
  --group GROUP         Request a permission group. Omit for an independent client.
                        1-64 ASCII letters, digits, dots, hyphens or underscores;
                        start with a letter or digit. The host must approve the request.
  --usbip               Exclusive Linux USB slot (or STAFF_DEVICE_USBIP=1); no --group.
                        Requires Server --usbip and a USB receiver.
  --usb-host            Exclusive Linux USB via the host service (or STAFF_DEVICE_USB_HOST=1).
                        Requires a free local ADB port. No --group, --usbip or usb-receiver.
  --mixed               One Linux gateway for shared + exclusive USB phones (per assignment).
                        Requires matching Server --usbip, host service and adb. No group or slot.
  --adb-port PORT       Dedicated local ADB port (ANDROID_ADB_SERVER_PORT, default 5037)
  --device ID|SERIAL    Device ID, unique ID prefix (8+ characters) or exact ADB serial
  --timeout SECONDS     wait-ready deadline (default 180). Select one device if there are several.
  --after-boot ID       Require a different boot ID from the one recorded before reboot
  --json                Machine-readable status or wait-ready result
  -h, --help            Show this help
  -v, --version         Show version

Examples (Windows or Linux):
  staff-device-client --server 192.168.1.100 --name test-1
  staff-device-client -d --server 192.168.1.100 --name test-1 --group mobile-qa

By default, share approved devices by real serial on 127.0.0.1. Start before local adb.
Use a free --adb-port and the same port for adb -P. Existing ADB servers are not replaced.
Use the matching Server build (protocol v2). TCP is unencrypted; use a trusted isolated network.
Keep STAFF_DEVICE_HOME/client private and writable across restarts. Never bake keys into images.
No prompts. Verify the client fingerprint and approve on the host.
Use ADB_PATH (USB) and FASTBOOT_PATH (shared Fastboot TCP) to override tool paths.
Run once per container. Use stop from the same account and ADB port, Ctrl+C or SIGTERM to exit.`;

export function lockPath(port: number) {
    const name = "staff-device-adb-" + port;
    return process.platform === "win32" ? "\\\\.\\pipe\\" + name : "\0" + name;
}

const bootUuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const serial = /^[\w.-]{1,128}$/;
export function validDevices(devices: Attached[]) {
    return (
        Array.isArray(devices) &&
        devices.length <= 32 &&
        devices.every(
            d =>
                d &&
                typeof d.id === "string" &&
                /^[0-9a-f-]{36}$/.test(d.id) &&
                typeof d.online === "boolean" &&
                (d.status === undefined ||
                    (typeof d.status === "string" && /^[a-z]{1,24}$/.test(d.status))) &&
                (d.fastboot === undefined || typeof d.fastboot === "boolean") &&
                !(d.online && d.fastboot) &&
                (d.bootId === undefined ||
                    d.bootId === "" ||
                    (typeof d.bootId === "string" && bootUuid.test(d.bootId))) &&
                (d.model === undefined ||
                    (typeof d.model === "string" &&
                        d.model.length <= 128 &&
                        !/\p{Cc}/u.test(d.model))),
        ) &&
        new Set(devices.map(d => d.id)).size === devices.length
    );
}

export type AccessMode = "shared" | "usb";
export type Snapshot = {
    state: "disconnected" | "pending" | "approved" | "unavailable";
    devices: (Required<Attached> & {
        adb: string;
        active: boolean;
        localTransport?: number;
        mode?: AccessMode;
    })[];
};

async function read(socket: Socket) {
    const chunks: Buffer[] = [];
    try {
        for await (const chunk of socket) {
            if (socket.bytesRead > 65536) throw Error("Response too large");
            chunks.push(chunk);
        }
        return Buffer.concat(chunks);
    } finally {
        socket.destroy();
    }
}

async function readLock(port: number, signal: AbortSignal) {
    const data = await read(createConnection({ path: lockPath(port), signal }));
    const snapshot: Snapshot = JSON.parse(data.toString());
    if (
        !["disconnected", "pending", "approved"].includes(snapshot.state) ||
        !validDevices(snapshot.devices) ||
        (snapshot.state !== "approved" && snapshot.devices.length) ||
        snapshot.devices.some(
            d =>
                (d.mode !== undefined && d.mode !== "shared" && d.mode !== "usb") ||
                typeof d.adb !== "string" ||
                (d.adb && !serial.test(d.adb)) ||
                (d.localTransport !== undefined &&
                    (!Number.isSafeInteger(d.localTransport) || d.localTransport < 1)) ||
                typeof d.active !== "boolean" ||
                typeof d.status !== "string" ||
                typeof d.model !== "string" ||
                typeof d.bootId !== "string" ||
                typeof d.fastboot !== "boolean",
        )
    )
        throw Error("Invalid local status");
    return snapshot;
}

// Ask the existing local daemon only. Invoking the adb CLI could start or replace it.
export async function adbList(port: number, signal: AbortSignal, long = false) {
    return queryAdb(port, signal, long ? "host:devices-l" : "host:devices");
}

export async function queryAdb(port: number, signal: AbortSignal, request: string) {
    const socket = createConnection({ host: "127.0.0.1", port, signal });
    socket.write(Buffer.byteLength(request).toString(16).padStart(4, "0") + request);
    const bytes = await read(socket);
    const header = bytes.toString("utf8", 0, 8);
    if (!/^OKAY[\da-fA-F]{4}$/.test(header) || bytes.length !== 8 + parseInt(header.slice(4), 16))
        throw Error("Invalid ADB response");
    return bytes.toString("utf8", 8);
}

function matches(d: Snapshot["devices"][number], device?: string) {
    // Serials are case-sensitive and can be shorter than an ID prefix.
    return (
        !device || d.adb === device || (device.length >= 8 && d.id.startsWith(device.toLowerCase()))
    );
}

async function inspect(port: number, deadline: number, device?: string) {
    // A slow heartbeat must not consume the final lock read's timeout. Every
    // operation is still bounded by the same absolute wait-ready deadline.
    function timeout() {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) throw Error("Status timeout");
        return AbortSignal.timeout(Math.min(2000, remaining));
    }
    const before = await readLock(port, timeout());
    const active = before.devices.filter(d => d.active && matches(d, device));
    if (!active.length) return before;
    const rows = new Set((await adbList(port, timeout()).catch(() => "")).split("\n"));
    // The local gateway builds its own list. Check the actual signed data path
    // before treating a row as usable, without disturbing existing device streams.
    await Promise.all(
        active.map(async d => {
            if (d.localTransport !== undefined && rows.has(`${d.adb}\tdevice`))
                d.active = await heartbeat(port, d.localTransport, timeout()).catch(() => false);
        }),
    );
    // A pause, revocation or reconnect can arrive while ADB is responding.
    const current = await readLock(port, timeout());
    for (const d of current.devices) {
        d.active &&=
            rows.has(`${d.adb}\tdevice`) &&
            active.some(
                old =>
                    old.active &&
                    old.id === d.id &&
                    old.adb === d.adb &&
                    old.mode === d.mode &&
                    old.bootId === d.bootId &&
                    old.localTransport === d.localTransport,
            );
    }
    return current;
}

function options(wait: boolean) {
    const { values } = parseArgs({
        args: process.argv.slice(3),
        options: {
            "adb-port": { type: "string" },
            device: { type: "string" },
            timeout: { type: "string" },
            "after-boot": { type: "string" },
            json: { type: "boolean" },
            help: { type: "boolean", short: "h" },
        },
    });
    const { device, timeout, "after-boot": after } = values;
    if (
        (!wait && (timeout !== undefined || after !== undefined)) ||
        (timeout !== undefined &&
            (!/^[1-9]\d*$/.test(timeout) || !Number.isSafeInteger(Number(timeout) * 1000))) ||
        (device !== undefined && !serial.test(device)) ||
        (after !== undefined && !bootUuid.test(after))
    )
        throw Error("Invalid arguments");
    const port = portNumber(values["adb-port"] ?? process.env.ANDROID_ADB_SERVER_PORT, 5037);
    return {
        wait,
        port,
        device,
        timeout: Number(timeout ?? 180),
        after: after?.toLowerCase(),
        help: values.help,
    };
}

function result(snapshot: Snapshot, error: string | null = null) {
    const devices = snapshot.devices.map(
        ({ id, model, adb, online, active, fastboot, status, bootId, mode }) => ({
            id,
            mode,
            model,
            adb,
            online,
            adbOnline: online && active,
            fastboot,
            status,
            bootId,
            ready: online && active && status === "ready",
        }),
    );
    const ready = !error && devices.length > 0 && devices.every(d => d.ready);
    return { state: snapshot.state, ready, devices, error };
}

const unavailable: Snapshot = { state: "unavailable", devices: [] };
async function poll({ wait, port, device, timeout, after }: ReturnType<typeof options>) {
    const deadline = performance.now() + timeout * 1000;
    let snapshot: Snapshot;
    let id: string | undefined;
    do {
        const current = await inspect(port, deadline, device).catch(() => unavailable);
        const devices = current.devices.filter(d => matches(d, device));
        snapshot = { state: current.state, devices };
        if ((wait || device) && devices.length > 1) return result(snapshot, "ambiguous-device");
        if (!wait) {
            if (snapshot.state === "unavailable") return result(snapshot, "client-unavailable");
            if (device && !devices.length) return result(snapshot, "device-not-found");
            return result(snapshot);
        }
        // Never let a reassigned serial or a new sole device satisfy an earlier wait.
        const target = devices[0];
        id ??= target?.id;
        if (target && target.id !== id) snapshot.devices = [];
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        const view = result(snapshot);
        if (view.ready && (!after || (target.bootId && target.bootId.toLowerCase() !== after)))
            return view;
        await delay(Math.min(500, remaining));
    } while (performance.now() < deadline);
    return result(snapshot, "timeout");
}

function text({ state, ready, devices, error }: ReturnType<typeof result>) {
    const lines = [state + (ready ? " ready" : " not ready")];
    for (const d of devices)
        lines.push(
            `${d.id} ${d.mode ? d.mode + " " : ""}${d.adb || "-"} ${d.status} adb=${d.adbOnline ? "device" : "offline"} bootId=${d.bootId || "-"} ${d.model}`.trim(),
        );
    if (error === "ambiguous-device") lines.push("Multiple matches; specify --device ID or SERIAL");
    else if (error) lines.push(error);
    if (error === "invalid-arguments") lines.push(usage);
    return lines.join("\n");
}

export async function query(command: "status" | "wait-ready") {
    let args;
    try {
        args = options(command === "wait-ready");
    } catch {
        // Keep argument errors machine-readable without echoing arbitrary input.
    }
    if (args?.help) {
        console.log(usage);
        return 0;
    }
    const view = args ? await poll(args) : result(unavailable, "invalid-arguments");
    const output = process.argv.includes("--json") ? JSON.stringify(view) : text(view);
    await new Promise<void>(resolve => process.stdout.write(output + "\n", () => resolve()));
    return view.error ? 1 : 0;
}
