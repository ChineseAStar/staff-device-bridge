import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fingerprint } from "../../../shared/wire.js";
import { lockPath } from "./status.js";

const home = resolve(process.env.STAFF_DEVICE_HOME || join(homedir(), ".staff-device"), "client");

// Trust on first use is scoped to HOST:PORT, never to a name supplied by the peer.
// Install the first pin exclusively, even when two ADB ports connect at the same time.
export function rememberServer(address: string, pin: string) {
    const file = join(home, `${fingerprint(Buffer.from(address))}.pin`);
    try {
        mkdirSync(home, { recursive: true, mode: 0o700 });
        writeFileSync(file, pin + "\n", { flag: "wx", mode: 0o600 });
        console.error(`First connection: saved server certificate for ${address} in ${file}`);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST")
            throw Error(
                "Cannot save server certificate. Set a writable STAFF_DEVICE_HOME or specify --pin.",
            );
        if (readFileSync(file, "utf8").trim() !== pin)
            throw Error(
                `Certificate mismatch for ${address}. Check --show-pin on the host before replacing ${file}.`,
            );
    }
}

const stopFile = (port: number) => join(home, `stop-${port}`);
const stopPath = (port: number) => lockPath(port) + "-stop";

// Keep the public local status socket read-only. Only the owner of this run's
// private file can stop it. Never send a signal to a PID from a stale file.
export async function enableStop(port: number, stop: (reply: Socket) => void) {
    const token = randomBytes(32);
    const server = createServer(socket => {
        socket.on("error", () => socket.destroy());
        socket.setTimeout(2000, () => socket.destroy());
        socket.on("readable", () => {
            const request: Buffer | null = socket.read(token.length);
            if (!request) return;
            if (!token.equals(request)) return socket.destroy();
            socket.setTimeout(0);
            socket.removeAllListeners("readable");
            stop(socket);
        });
    });
    server.listen(stopPath(port));
    await once(server, "listening");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const path = stopFile(port);
    const temp = `${path}.${process.pid}`;
    writeFileSync(temp, token, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
    process.once("exit", () => {
        try {
            unlinkSync(path);
        } catch {
            /* Already removed. */
        }
    });
}

export async function requestStop(port: number) {
    try {
        const token = readFileSync(stopFile(port));
        if (token.length !== 32) throw Error("Invalid stop file");
        const socket = createConnection({
            path: stopPath(port),
            signal: AbortSignal.timeout(30000),
        });
        socket.write(token);
        let result = "";
        for await (const chunk of socket) {
            result += chunk;
            if (result.length > 7) break;
        }
        if (result !== "stopped") throw Error("No acknowledgement");
        console.log(`Stopped client on ADB port ${port}.`);
        return 0;
    } catch {
        console.error(
            `No stop confirmation for ADB port ${port}. Check the running account, STAFF_DEVICE_HOME and --adb-port.`,
        );
        return 1;
    }
}
