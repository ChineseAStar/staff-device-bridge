import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { connect, createServer, Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { adbList } from "./status.js";

const path = "/dev/.staff-device-usb";
const loopback = "127.0.0.1";

function privateSocket() {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSocket() && (stat.mode & 0o7777) === 0o600) {
        if (stat.uid === process.geteuid?.()) return true;
        // The host may still be between bind and chown. Never connect as-is.
        if (stat.uid === 0) return false;
    }
    throw Error(`Expected a private USB host socket (${path}, current UID, mode 0600)`);
}

// Check every channel, including reconnects. Never fall back to the slot or TCP.
export function connectUsbHost() {
    try {
        if (!privateSocket()) throw Error(`USB host service unavailable: missing ${path}`);
        return connect(path);
    } catch (error) {
        return new Socket().destroy(error as Error);
    }
}

async function checkPort(port: number) {
    const test = createServer(socket => socket.destroy());
    test.listen(port, loopback);
    await once(test, "listening").catch(() => {
        throw Error(
            `Cannot bind ${loopback}:${port}. Leave existing ADB running; choose a free --adb-port.`,
        );
    });
    const address = test.address();
    await new Promise<void>(resolve => test.close(() => resolve()));
    if (!address || typeof address === "string") throw Error("No local ADB port");
    return address.port;
}

// The guardian repeats the bind check and verifies its own listener. Never
// adopt another process which bound the chosen port in the meantime.
export const privateAdbPort = () => checkPort(0);

export async function requestUsbHost(port: number, recovering: boolean) {
    await checkPort(port);
    // Only the actual signing worker makes the request and connects to the host.
    process.title = "sd-usb-request";
    const deadline = recovering ? Infinity : performance.now() + 16000;
    while (!privateSocket()) {
        if (performance.now() >= deadline)
            throw Error(
                `Timed out waiting for ${path}. Check the USB host service and container eligibility.`,
            );
        await delay(recovering ? 1000 : 200);
    }
}

// /proc/<pid>/net is namespace-wide. Match the LISTEN inode against this live
// child's own descriptors as well, before even probing the smart socket.
function ownsListener(child: ChildProcess, port: number) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
    const proc = `/proc/${child.pid}`;
    const suffix = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
    const descriptors = new Set<string>();
    for (const fd of readdirSync(`${proc}/fd`)) {
        try {
            descriptors.add(readlinkSync(`${proc}/fd/${fd}`));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    let found = false;
    for (const table of ["tcp", "tcp6"]) {
        let rows: string;
        try {
            rows = readFileSync(`${proc}/net/${table}`, "utf8");
        } catch (error) {
            if (table === "tcp6" && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
        }
        for (const line of rows.split("\n")) {
            const row = line.trim().split(/\s+/);
            if (
                row[3] !== "0A" ||
                !row[1].endsWith(suffix) ||
                !descriptors.has(`socket:[${row[9]}]`)
            )
                continue;
            if (row[1] !== `0100007F${suffix}`)
                throw Error(`adb listener is not restricted to ${loopback}:${port}`);
            found = true;
        }
    }
    return found;
}

async function waitForAdb(child: ChildProcess, port: number, shutdown: AbortSignal) {
    const timeout = AbortSignal.timeout(8000);
    const signal = AbortSignal.any([shutdown, timeout]);
    try {
        await once(child, "spawn").catch((error: NodeJS.ErrnoException) => {
            throw Error(`adb spawn failed: ${error.code ?? "unknown error"}`);
        });
        while (!ownsListener(child, port)) {
            if (!child.pid || child.exitCode !== null || child.signalCode !== null)
                throw Error(
                    `adb exited before listening: ${child.signalCode ?? `exit ${child.exitCode}`}`,
                );
            await delay(100, undefined, { signal });
        }
        await adbList(port, signal);
        if (!ownsListener(child, port)) throw Error("adb lost its listener");
    } catch (error) {
        const reason = timeout.aborted ? "timed out" : (error as Error).message;
        throw Error(
            `Cannot verify private adb at ${loopback}:${port} (${reason}). Check ADB_PATH, --adb-port and /proc access.`,
        );
    }
}

type Notice = { ready: true } | { down: string } | { error: string };

// This IPC child owns the foreground server. Even SIGKILL of the worker closes
// its IPC endpoint. Never ask an ADB service to stop or signal a recorded PID.
export async function guardAdb(port: number) {
    const shutdown = new AbortController();
    const stop = () => shutdown.abort();
    process.once("disconnect", stop);
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    function send(notice: Notice) {
        if (process.connected && !shutdown.signal.aborted)
            process.send!(notice, (error: Error | null) => {
                if (error) stop();
            });
    }
    const retries: number[] = [];
    try {
        while (process.connected && !shutdown.signal.aborted) {
            await checkPort(port);
            if (shutdown.signal.aborted) break;
            // Stock adb rejects numeric hosts in -L. Without -a, tcp:PORT
            // requests loopback only. Check the actual listener before use.
            const child = spawn(
                process.env.ADB_PATH || "adb",
                ["-L", `tcp:${port}`, "nodaemon", "server"],
                {
                    stdio: "ignore",
                    env: {
                        ...process.env,
                        ANDROID_SERIAL: undefined,
                        ADB_SERVER_SOCKET: undefined,
                        ANDROID_ADB_SERVER_ADDRESS: undefined,
                        ANDROID_ADB_SERVER_PORT: undefined,
                        ADB_LIBUSB: "0",
                        ADB_USB_LINUX_POLL_INTERVAL_MS: "350",
                        ADB_MDNS: "0",
                        ADB_MDNS_AUTO_CONNECT: "0",
                    },
                },
            );
            const exited = once(child, "close").catch(() => []);
            function terminate() {
                if (child.kill("SIGTERM")) setTimeout(() => child.kill("SIGKILL"), 1000).unref();
            }
            try {
                await waitForAdb(child, port, shutdown.signal);
                shutdown.signal.throwIfAborted();
                send({ ready: true });
                shutdown.signal.addEventListener("abort", terminate, { once: true });
                await exited;
            } finally {
                shutdown.signal.removeEventListener("abort", terminate);
                if (child.pid && child.exitCode === null && child.signalCode === null) terminate();
                await exited;
            }
            if (shutdown.signal.aborted) break;
            const now = Date.now();
            while (retries.length && retries[0] <= now - 60000) retries.shift();
            if (retries.length >= 3) throw Error("Private adb restart limit reached");
            retries.push(now);
            send({
                down: `Private adb exited (${child.signalCode ?? child.exitCode}); restarting in 2s`,
            });
            await delay(2000, undefined, { signal: shutdown.signal });
        }
    } catch (error) {
        send({ error: (error as Error).message });
    }
}

export class HostAdb {
    private guardian?: ChildProcess;
    private session?: AbortController;
    private closed?: Promise<void>;
    get signal() {
        return this.session?.signal;
    }
    start(port: number, lost: (message: string) => void, failed: (message: string) => void) {
        const child = fork(import.meta.filename, ["usb-adb-guardian", String(port)], {
            execArgv: [],
            stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        this.guardian = child;
        let started = false;
        let failure = "Private adb guardian exited unexpectedly";
        child.once("error", error => {
            failure = error.message;
        });
        this.closed = once(child, "exit").then(
            () => {},
            () => {},
        );
        return new Promise<void>((resolve, reject) => {
            child.on("message", (notice: Notice) => {
                if (!this.guardian) return;
                if ("error" in notice) failure = notice.error;
                else if ("down" in notice) {
                    this.session?.abort();
                    this.session = undefined;
                    lost(notice.down);
                } else {
                    this.session = new AbortController();
                    started = true;
                    resolve();
                }
            });
            void this.closed!.then(() => {
                this.session?.abort();
                this.session = undefined;
                if (!this.guardian) return;
                this.guardian = undefined;
                if (started) failed(failure);
                else reject(Error(failure));
            });
        });
    }
    async stop() {
        const child = this.guardian;
        this.guardian = undefined;
        this.session?.abort();
        this.session = undefined;
        if (child?.connected) child.disconnect();
        await this.closed;
    }
}
