import client from "../packages/client/package.json" with { type: "json" };

// The console and CLI must recommend the same client, even on a server-only release.
export function clientCommand(endpoint: string, local = false, pin?: string) {
    const run = local
        ? `npx --offline -y --package ./staff-device-client-${client.version}.tgz staff-device-client`
        : `npx -y staff-device-client@${client.version}`;
    return `${run} --server ${endpoint}` + (pin ? ` --pin ${pin}` : "");
}
