import { execFile } from "node:child_process";
import { once } from "node:events";
import { chownSync, globSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const host = "127.0.0.1";

// Different slots can live in different processes. Lock just the VHCI handoff
// and port record, not the network handshake or transfers. No filesystem lock.
async function attachLock(signal: AbortSignal) {
    const lock = createServer(socket => socket.destroy());
    for (;;) {
        signal.throwIfAborted();
        lock.listen("\0staff-device-vhci-attach");
        try {
            await once(lock, "listening");
            return lock;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
            await delay(20, undefined, { signal });
        }
    }
}

async function read(socket: Socket, size: number, signal: AbortSignal): Promise<Buffer> {
    const chunks: Buffer[] = [];
    while (size) {
        signal.throwIfAborted();
        // Consume partial frames before subscribing again to readable.
        const data: Buffer | null = socket.read(Math.min(size, socket.readableLength || size));
        if (data) {
            chunks.push(data);
            size -= data.length;
        } else {
            if (!socket.readable) throw Error("Truncated USB/IP packet");
            await once(socket, "readable", { signal });
        }
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

async function negotiate(local: Socket, remote: Socket, busId: string, signal: AbortSignal) {
    const request = Buffer.alloc(40);
    request.writeUInt32BE(0x01118003); // USB/IP 1.1.1 OP_REQ_IMPORT
    request.write(busId, 8);
    if (
        !(await read(local, 8, signal)).equals(request.subarray(0, 8)) ||
        !(await read(local, 32, signal)).equals(request.subarray(8)) ||
        local.readableLength
    )
        throw Error("Unexpected USB/IP import request");
    remote.write(request);
    const header = await read(remote, 8, signal);
    if (header.readUInt32BE() !== 0x01110003 || header.readUInt32BE(4) !== 0)
        throw Error("USB/IP import refused");
    const device = await read(remote, 312, signal);
    if (!device.subarray(256, 288).equals(request.subarray(8)) || local.readableLength)
        throw Error("Unexpected USB/IP device");
    const original = parseInt(busId, 16);
    if (
        device.readUInt32BE(288) !== original >>> 16 ||
        device.readUInt32BE(292) !== (original & 0xffff)
    )
        throw Error("Unexpected USB/IP device number");
    return { header, device, original };
}

// VHCI sends our local devid on SUBMIT and UNLINK. Only rewrite headers, never OUT data.
async function requests(
    local: Socket,
    remote: Socket,
    id: number,
    original: number,
    signal: AbortSignal,
) {
    for (;;) {
        const header = await read(local, 48, signal);
        const command = header.readUInt32BE();
        if (
            (command !== 1 && command !== 2) ||
            header.readUInt32BE(8) !== id ||
            (command === 1 && (header.readUInt32BE(12) > 1 || header.readInt32BE(32) > 0))
        )
            throw Error("Unexpected USB/IP command");
        header.writeUInt32BE(original, 8);
        if (!remote.write(header)) await once(remote, "drain", { signal });
        if (command === 2 || header.readUInt32BE(12) === 1) continue;
        for (let left = header.readUInt32BE(24); left > 0;) {
            const chunk = await read(local, Math.min(left, 65536), signal);
            if (!remote.write(chunk)) await once(remote, "drain", { signal });
            left -= chunk.length;
        }
    }
}

function findPort(status: string[], id: number) {
    const matches = [];
    for (const file of status) {
        for (const line of readFileSync(file, "utf8").split("\n")) {
            const [, port, state, , devid, , name] = line.trim().split(/\s+/);
            // Only VDEV_ST_USED supplies a local USB device name.
            if (Number(state) === 6 && parseInt(devid, 16) === id)
                matches.push({ file, port: Number(port), name });
        }
    }
    if (matches.length > 1) throw Error("Ambiguous VHCI device");
    return matches.at(0);
}

// usbip narrows both numbers to uint8_t. Reserve both bytes of the TCP port
// until the synthetic devid is visible in status, even across processes.
async function reserve(listener: Server, status: string[], signal: AbortSignal) {
    for (let attempt = 0; attempt < 4; attempt++) {
        listener.listen(0, host);
        await once(listener, "listening");
        signal.throwIfAborted();
        const address = listener.address();
        if (!address || typeof address === "string") throw Error("No USB/IP listener");
        const tcp = address.port;
        const id = ((tcp >>> 8) << 16) | (tcp & 255);
        if (!findPort(status, id)) return { tcp, id };
        listener.close();
        await once(listener, "close");
    }
    throw Error("VHCI device number in use");
}

async function deviceNode(status: string[], id: number, serial: string, protocol: string) {
    const port = findPort(status, id);
    if (!port || !/^\d+-\d+$/.test(port.name)) return;
    const bus = Number(port.name.split("-")[0]);
    const root = join(dirname(port.file), `usb${bus}`, port.name);
    // Some sysfs attributes take the USB device lock. Keep servicing VHCI while reading.
    const interfaces = (await readdir(root)).filter(name => name.startsWith(port.name + ":"));
    if (!interfaces.length) return;
    if (interfaces.length !== 1) throw Error("Ambiguous virtual USB interface");
    const attr = async (key: string) =>
        (await readFile(join(root, key), "utf8")).replace(/\n$/, "");
    const [identity, busnum, count, devnum, majorMinor, cls, sub, proto] = await Promise.all([
        attr("serial"),
        attr("busnum"),
        attr("bNumInterfaces"),
        attr("devnum"),
        attr("dev"),
        attr(`${interfaces[0]}/bInterfaceClass`),
        attr(`${interfaces[0]}/bInterfaceSubClass`),
        attr(`${interfaces[0]}/bInterfaceProtocol`),
    ]);
    if (
        identity !== serial ||
        Number(busnum) !== bus ||
        Number(count) !== 1 ||
        (cls + sub + proto).toLowerCase() !== "ff42" + protocol
    )
        throw Error("Unexpected virtual USB identity or interface");
    const dev = Number(devnum);
    const minor = (bus - 1) * 128 + dev - 1;
    if (!Number.isInteger(dev) || dev < 1 || dev > 127 || majorMinor !== `189:${minor}`)
        throw Error("Invalid USB device number");
    const path = join(String(bus).padStart(3, "0"), String(dev).padStart(3, "0"));
    const source = lstatSync(join("/dev/bus/usb", path));
    const rdev = (189 << 8) | (minor & 255) | ((minor & ~255) << 12);
    if (!source.isCharacterDevice() || source.rdev !== rdev) throw Error("Invalid USB device node");
    return { ...port, minor, path, source };
}

// attach writes this record *after* handing the socket to VHCI. Wait for process exit,
// even on early disconnect, and retire only our exact record, not a reused port's.
function removeRecord(tcp: number, busId: string) {
    for (const file of globSync("/run/vhci_hcd/port*")) {
        if (!/\/port\d+$/.test(file)) continue;
        try {
            if (readFileSync(file, "utf8") === `${host} ${tcp} ${busId}\n`) return unlinkSync(file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
}

type Inspect = () => ReturnType<typeof deviceNode>;

async function enumerate(inspect: Inspect, signal: AbortSignal) {
    const deadline = Date.now() + 10000;
    do {
        signal.throwIfAborted();
        try {
            const device = await inspect();
            if (device) return device;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await delay(100, undefined, { signal });
    } while (Date.now() < deadline);
    throw Error("USB enumeration timed out");
}

async function publish(
    device: Awaited<ReturnType<typeof enumerate>>,
    inspect: Inspect,
    directory: string,
    uid: number,
    signal: AbortSignal,
    mounted: (usbPath: string) => void,
) {
    signal.throwIfAborted();
    const path = join(directory, device.path);
    const parent = dirname(path);
    if (!lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent, { mode: 0o755 });
    const dir = lstatSync(parent);
    if (!dir.isDirectory() || dir.uid !== 0 || dir.mode & 0o022)
        throw Error("Invalid private USB bus directory");
    if (lstatSync(path, { throwIfNoEntry: false })) throw Error("Private USB node already exists");
    // Never abort mknod mid-creation: only its success establishes ownership.
    await run("mknod", ["-m", "0600", path, "c", "189", String(device.minor)]);
    const node = lstatSync(path);
    const owned = () => {
        const current = lstatSync(path, { throwIfNoEntry: false });
        return current?.ino === node.ino && current.dev === node.dev;
    };
    const remove = () => {
        if (owned()) unlinkSync(path);
    };
    process.once("exit", remove);
    try {
        if (
            !node.isCharacterDevice() ||
            node.rdev !== device.source.rdev ||
            (node.mode & 0o777) !== 0o600
        )
            throw Error("Invalid private USB node");
        async function check() {
            signal.throwIfAborted();
            const current = await inspect();
            signal.throwIfAborted();
            if (
                current?.port !== device.port ||
                current.file !== device.file ||
                current.name !== device.name ||
                current.path !== device.path ||
                current.source.ino !== device.source.ino ||
                !owned()
            )
                throw Error("Virtual USB device disconnected");
        }
        await check();
        signal.throwIfAborted();
        chownSync(path, uid, uid);
        mounted(device.name);
        for (;;) {
            await delay(500, undefined, { signal });
            await check();
        }
    } finally {
        process.off("exit", remove);
        remove();
    }
}

export async function importUsb(
    socket: Socket,
    busId: string,
    serial: string,
    mode: "adb" | "fastboot",
    directory: string,
    uid: number,
    signal: AbortSignal,
    mounted: (usbPath: string) => void,
): Promise<void> {
    const stopped = new AbortController();
    const live = AbortSignal.any([signal, stopped.signal]);
    const fail = (error: Error) => stopped.abort(error);
    const closed = () => fail(Error("USB/IP connection closed"));
    function watch(stream: Socket) {
        stream.once("error", fail).once("end", closed).once("close", closed);
    }
    watch(socket);
    let peer: Socket | undefined;
    const listener = createServer({ pauseOnConnect: true }, local => {
        if (peer || live.aborted) return local.destroy();
        peer = local;
        watch(local);
    });
    listener.on("error", fail);
    listener.maxConnections = 1;
    const disconnect = () => {
        socket.destroy();
        // A TCP close tears down precisely this VHCI connection. A delayed detach -p
        // could disconnect the next occupant of a port after an unexpected unplug.
        peer?.destroy();
    };
    live.addEventListener("abort", disconnect, { once: true });
    try {
        if (signal.aborted) return;
        if (
            !/^[0-7][a-f0-9]{7}$/.test(busId) ||
            busId.startsWith("00") ||
            !serial ||
            (mode !== "adb" && mode !== "fastboot") ||
            !Number.isInteger(uid) ||
            uid <= 0 ||
            uid >= 0xffffffff
        )
            throw Error("Invalid USB import parameters");
        if (!socket.readable || !socket.writable) throw Error("USB/IP socket closed");
        const status = globSync("/sys/devices/platform/vhci_hcd.*/status");
        if (!status.length) throw Error("VHCI unavailable");
        const { tcp, id } = await reserve(listener, status, live);
        const connected = once(listener, "connection", { signal: live });
        let lock: Server | undefined;
        let handed = false;
        const command = run(
            "usbip",
            ["--tcp-port", String(tcp), "attach", "-r", host, "-b", busId],
            { timeout: 20000 },
        ).then(() => {
            if (!handed) fail(Error("usbip exited before import"));
        }, fail);
        try {
            await connected;
            if (!peer) throw Error("USB/IP connection missing");
            const local = peer;
            const { header, device, original } = await negotiate(local, socket, busId, live);
            lock = await attachLock(live);
            live.throwIfAborted();
            device.writeUInt32BE(tcp >>> 8, 288);
            device.writeUInt32BE(tcp & 255, 292);
            handed = true;
            local.write(Buffer.concat([header, device]));
            socket.pipe(local);
            void requests(local, socket, id, original, live).catch(fail);
        } finally {
            if (!handed) disconnect();
            await command;
            try {
                if (handed) removeRecord(tcp, busId);
            } finally {
                lock?.close();
            }
        }
        const inspect = () => deviceNode(status, id, serial, mode === "adb" ? "01" : "03");
        const device = await enumerate(inspect, live);
        listener.close();
        await publish(device, inspect, directory, uid, live, mounted);
    } catch (error) {
        if (signal.aborted) return;
        if (error instanceof Error && error.name === "AbortError") throw live.reason ?? error;
        throw error;
    } finally {
        stopped.abort();
        disconnect();
        if (listener.listening) listener.close();
    }
}
