import { once } from "node:events";
import {
    chmodSync,
    chownSync,
    existsSync,
    globSync,
    lstatSync,
    mkdirSync,
    unlinkSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import {
    messages,
    usbControl,
    usbChannel,
    usbWebChannel,
    writeMessage,
    type Challenge,
    type Hello,
    type UsbTarget,
} from "../../../shared/wire.js";
import { importUsb } from "./usb-import.js";

const socketName = ".staff-device";
export const receiverPath = `/dev/bus/usb/${socketName}`;

// Read precisely one header, leaving any following binary data paused.
function header(socket: Socket) {
    return new Promise<unknown>((resolve, reject) => {
        const closed = () => reject(Error("USB handshake interrupted"));
        socket.once("close", closed);
        messages(
            socket,
            value => {
                socket.off("close", closed);
                resolve(value);
            },
            true,
        );
        socket.resume();
    });
}

async function relay(
    local: Socket,
    remote: Socket,
    address: string,
    directory: string,
    uid: number,
    signal: AbortSignal,
) {
    const { v, challenge } = (await header(remote)) as Challenge;
    local.write(JSON.stringify({ v, challenge, address }) + "\n");
    const hello = (await header(local)) as Hello;
    const channel = hello?.device;
    if (typeof channel !== "string" || hello.group !== undefined) return;
    if (channel === usbControl || usbWebChannel.test(channel)) {
        local.setTimeout(0);
        writeMessage(remote, hello);
        local.pipe(remote);
        remote.pipe(local);
        await once(local, "close");
        return;
    }
    const match = usbChannel.exec(channel);
    if (!match) return;
    local.setTimeout(35000);
    local.on("data", () => local.destroy()).resume();
    writeMessage(remote, hello);
    const { id, mode, serial } = (await header(remote)) as UsbTarget;
    if (
        id !== match[1] ||
        mode !== match[2] ||
        typeof serial !== "string" ||
        !/^[\w.-]{1,126}$/.test(serial)
    )
        return;
    await importUsb(remote, match[3], serial, mode, directory, uid, signal, usbPath => {
        local.setTimeout(0);
        const ack = { id, mode, serial, usbPath, usbWeb: 1 };
        writeMessage(local, ack);
    });
}

// The host administrator fixes all three capabilities: upstream, directory and UID.
// The container can sign a request, not choose a host path, run a command or feed
// the kernel USB/IP packets. Only the configured server supplies those packets.
export async function receiveUsb(host: string, port: number, slot: string, uid: number) {
    if (process.platform !== "linux" || process.getuid?.() !== 0)
        throw Error("usb-receiver requires Linux root");
    if (
        !/^[A-Za-z0-9][\w.-]{0,47}$/.test(slot) ||
        !Number.isInteger(uid) ||
        uid <= 0 ||
        uid >= 0xffffffff
    )
        throw Error("Specify --slot NAME and a non-root --uid UID");
    if (!existsSync("/sys/devices/platform/vhci_hcd.0/status")) throw Error("Load vhci_hcd first");
    const base = "/dev/staff-device";
    const directory = join(base, slot);
    const path = join(directory, socketName);
    const lock = createServer(socket => socket.destroy());
    lock.listen(`\0staff-device-usb-${slot}`);
    await once(lock, "listening");
    process.umask(0o022);
    for (const dir of [base, directory]) {
        mkdirSync(dir, { recursive: true, mode: dir === base ? 0o700 : 0o755 });
        const info = lstatSync(dir);
        if (!info.isDirectory() || info.uid !== 0 || info.mode & (dir === base ? 0o077 : 0o022))
            throw Error("Expected root-owned USB directory");
    }
    // A forced receiver exit can leave obsolete minors. Never reuse the old nodes.
    for (const node of globSync(`${directory}/[0-9][0-9][0-9]/[0-9][0-9][0-9]`)) {
        if (lstatSync(node).isCharacterDevice()) unlinkSync(node);
    }
    if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path);
    const clients = new Map<Socket, Promise<void>>();
    const server = createServer(local => {
        const remote = connect({ host, port });
        const session = new AbortController();
        const close = () => {
            session.abort();
            local.destroy();
            remote.destroy();
        };
        local.on("error", close).once("close", close);
        remote.on("error", close).once("close", close);
        local.setTimeout(10000, close);
        const task = relay(local, remote, `${host}:${port}`, directory, uid, session.signal)
            .catch(error => {
                if (!session.signal.aborted) console.error(`USB receiver: ${error.message}`);
            })
            .finally(() => {
                close();
                clients.delete(local);
            });
        clients.set(local, task);
    });
    server.maxConnections = 72;
    server.listen(path);
    await once(server, "listening");
    chmodSync(path, 0o600);
    chownSync(path, uid, uid);
    console.log(`USB receiver ready: ${directory} (UID ${uid})`);
    function stop() {
        server.close();
        for (const client of clients.keys()) client.destroy();
    }
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    await once(server, "close");
    await Promise.all(clients.values());
    lock.close();
}
