import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { Socket } from "node:net";
import { fork, type ChildProcess } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { clientHome, enableStop } from "./local.js";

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

// One worker writes the log; the USB supervisor only logs between workers.
export function backgroundLog(port: number, line: string) {
    const path = logPath(port);
    if (logSize(path) >= limit) renameSync(path, path + ".1");
    appendFileSync(path, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
}

type Started = { error?: string; fingerprint?: string; pid?: number };

// USB -d only. Keep the authenticated stop command available even between workers.
// The client, not this process, owns the device sockets and ADB status lock.
export async function superviseUsb(port: number) {
    const shutdown = new AbortController();
    let worker: ChildProcess | undefined;
    let reply: Socket | undefined;
    function stop(socket?: Socket) {
        if (shutdown.signal.aborted) return socket?.destroy();
        reply = socket;
        shutdown.abort();
        worker?.kill("SIGTERM");
    }
    process.once("SIGTERM", () => stop());
    process.once("SIGINT", () => stop());
    await enableStop(port, stop);
    const retries: number[] = [];
    while (!shutdown.signal.aborted) {
        const child = fork(import.meta.filename, process.argv.slice(2), {
            env: {
                ...process.env,
                STAFF_DEVICE_LAUNCHER: String(process.pid),
                STAFF_DEVICE_USB_WORKER: "1",
                STAFF_DEVICE_USB_RESUME: retries.length ? "1" : undefined,
            },
            execArgv: [],
            stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        worker = child;
        let started = false;
        child.once("message", (message: Started) => {
            started = !!message.fingerprint;
            if (process.connected)
                process.send!({ ...message, pid: child.pid }, () => process.disconnect());
            else if (message.error) backgroundLog(port, message.error);
        });
        const [code, signal] = await once(child, "exit");
        worker = undefined;
        if (shutdown.signal.aborted || code === 0 || signal === "SIGTERM" || signal === "SIGINT")
            break;
        if (!started) return 1;
        const now = Date.now();
        while (retries.length && retries[0] <= now - 60000) retries.shift();
        if (retries.length >= 3) {
            backgroundLog(
                port,
                "USB client restart limit reached; check logs before starting again",
            );
            return 1;
        }
        retries.push(now);
        backgroundLog(port, `USB client exited unexpectedly (${signal ?? code}); restarting in 2s`);
        await delay(2000, undefined, { signal: shutdown.signal }).catch(() => {});
    }
    const client = reply;
    if (client && !client.destroyed)
        await new Promise<void>(resolve => client.end("stopped", resolve));
    return 0;
}

// Run the installed entry point, never npx or a shell. Acknowledge local startup,
// not network approval or readiness.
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
        child.once("message", (result: Started) => {
            if (result.error) return finish(1, result.error);
            finish(
                0,
                `Client started in background (PID ${result.pid ?? child.pid}, ADB port ${port}).\n${result.fingerprint}\nLog: ${logPath(port)}\nUse status to check approval and readiness.`,
            );
        });
    });
}
