import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
export async function adb(port: number, ...args: string[]) {
    const { stdout } = await run(process.env.ADB_PATH || "adb", ["-P", String(port), ...args], {
        timeout: 12000,
        windowsHide: true,
        env: {
            ...process.env,
            ANDROID_SERIAL: undefined,
            ADB_SERVER_SOCKET: undefined,
            ANDROID_ADB_SERVER_ADDRESS: undefined,
        },
    });
    return stdout.trim();
}
export function portNumber(value: string | undefined, fallback: number) {
    if (value === undefined) return fallback;
    const port = Number(value);
    if (!/^\d+$/.test(value) || port < 1 || port > 65535)
        throw new Error("Invalid port (expected 1-65535)");
    return port;
}
