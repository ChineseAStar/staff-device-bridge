import client from "../packages/client/package.json" with { type: "json" };

export function validGroup(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}

// Only the explicitly selected offline tarball has a versioned filename.
export function clientPrefix(local = false) {
    return local
        ? `npx --offline -y --package ./staff-device-client-${client.version}.tgz staff-device-client`
        : "npx -y staff-device-client@latest";
}

export function clientCommand(endpoint: string, local = false, group = "", daemon = false) {
    if (group && !validGroup(group)) return "";
    return (
        `${clientPrefix(local)}${daemon ? " -d" : ""} --server ${endpoint}` +
        (group ? ` --group ${group}` : "")
    );
}
