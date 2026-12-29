import type { AdbTarget } from "../../../shared/wire.js";

// Non-negative lengths, enums and gateway-local IDs, not 32-bit bitwise integers.
function varint(n: number) {
    const bytes = [];
    while (n >= 128) {
        bytes.push(128 + (n % 128));
        n = Math.floor(n / 128);
    }
    bytes.push(n);
    return bytes;
}

// AOSP proto/adb_host.proto: Devices.device. Never serialize a channel or upstream ID.
export function devicesProto(
    devices: readonly (Pick<AdbTarget, "serial" | "remote" | "details"> & {
        transport: number;
        state: "device" | "offline";
    })[],
    text: boolean,
) {
    const chunks: Buffer[] = [];
    for (const d of devices) {
        const parts = d.details.split(" ");
        const find = (prefix: string) => parts.find(s => s.startsWith(prefix));
        const bytes: number[] = [];
        let body = "";
        function field(id: number, name: string, value?: string | number, label?: string) {
            if (value === undefined || value === "") return;
            if (text) {
                // Serial and details are restricted to printable ASCII without quotes.
                body += `  ${name}: ${label ?? JSON.stringify(value)}\n`;
            } else if (typeof value === "number") {
                bytes.push(id * 8, ...varint(value));
            } else {
                const data = Buffer.from(value);
                bytes.push(id * 8 + 2, ...varint(data.length), ...data);
            }
        }
        field(1, "serial", d.serial);
        if (d.state === "offline") field(2, "state", 6, "OFFLINE");
        else field(2, "state", 8, "DEVICE");
        field(3, "bus_address", find("usb:"));
        field(4, "product", find("product:")?.slice(8));
        field(
            5,
            "model",
            find("model:")
                ?.slice(6)
                .replace(/[^a-zA-Z0-9]/g, "_"),
        );
        field(6, "device", find("device:")?.slice(7));
        if (d.remote) field(7, "connection_type", 2, "SOCKET");
        else field(7, "connection_type", 1, "USB");
        // Speeds (8, 9) are not observed; omit proto3 defaults.
        field(10, "transport_id", d.transport);
        if (text) chunks.push(Buffer.from(`device {\n${body}}\n`));
        else chunks.push(Buffer.from([0x0a, ...varint(bytes.length), ...bytes]));
    }
    return Buffer.concat(chunks);
}
