import client from "../packages/client/package.json" with { type: "json" };

export function validGroup(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}

// The console and CLI must recommend the same client, even on a server-only release.
export function clientCommand(endpoint: string, local = false, pin?: string, group = "") {
    if (group && !validGroup(group)) return "";
    const run = local
        ? `npx --offline -y --package ./staff-device-client-${client.version}.tgz staff-device-client`
        : `npx -y staff-device-client@${client.version}`;
    return (
        `${run} --server ${endpoint}` +
        (pin ? ` --pin ${pin}` : "") +
        (group ? ` --group ${group}` : "")
    );
}
