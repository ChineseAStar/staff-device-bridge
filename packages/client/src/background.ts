import { fork } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { clientHome } from "./local.js";

const limit = 1024 * 1024;
const logPath = (port: number) => join(clientHome, `client-${port}.log`);

function logSize(path: string) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return 0;
    if (!info.isFile() || (process.platform !== "win32" && info.mode & 0o077))
        throw Error("Expected a private client log file");
    return info.size;
}

export function showLogs(port: number) {
    try {
        const file = logPath(port);
        if (!logSize(file)) throw Error();
        console.log(readFileSync(file, "utf8").trimEnd().split("\n").slice(-50).join("\n"));
        return 0;
    } catch {
        console.error(`Cannot read background log: ${logPath(port)}`);
        return 1;
    }
}

// Only the process holding the ADB lock writes or rotates this port's log.
export function backgroundLog(port: number, line: string) {
    const path = logPath(port);
    if (logSize(path) >= limit) renameSync(path, path + ".1");
    appendFileSync(path, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
}

// Run the installed entry point, never npx or a shell. The child owns the normal
// port lock and acknowledges local startup, not network approval or readiness.
export function launch(port: number) {
    const child = fork(import.meta.filename, process.argv.slice(2), {
        env: { ...process.env, STAFF_DEVICE_LAUNCHER: String(process.pid) },
        detached: true,
        execArgv: [],
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    return new Promise<number>(resolve => {
        const timer = setTimeout(() => {
            child.kill();
            finish(1, "Background startup timed out");
        }, 40000);
        function finish(code: number, message: string) {
            clearTimeout(timer);
            child.removeAllListeners("message");
            child.removeAllListeners("close");
            child.unref();
            console.error(message);
            resolve(code);
        }
        child.once("error", e => finish(1, e.message));
        child.once("close", () => finish(1, `Background startup failed. Check ${logPath(port)}`));
        child.once("message", (result: { error?: string; fingerprint?: string }) => {
            if (result.error) return finish(1, result.error);
            finish(
                0,
                `Client started in background (PID ${child.pid}, ADB port ${port}).\n${result.fingerprint}\nLog: ${logPath(port)}\nUse status to check approval and readiness.`,
            );
        });
    });
}
