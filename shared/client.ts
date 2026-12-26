import client from "../packages/client/package.json" with { type: "json" };

export const clientVersion = client.version;

export function validGroup(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}

export function clientPrefix(local = false) {
    return local
        ? `npx --offline -y --package ./staff-device-client-${clientVersion}.tgz staff-device-client`
        : "staff-device-client";
}

export function clientCommand(
    endpoint: string,
    local = false,
    group = "",
    daemon = false,
    usbHost = false,
    mixed = false,
) {
    if (usbHost && mixed) return "";
    if (group && (usbHost || mixed || !validGroup(group))) return "";
    const mode = mixed ? " --mixed" : usbHost ? " --usb-host" : "";
    return (
        `${clientPrefix(local)}${daemon ? " -d" : ""}${mode} --server ${endpoint}` +
        (group ? ` --group ${group}` : "")
    );
}
