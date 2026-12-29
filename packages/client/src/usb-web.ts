import type { Socket } from "node:net";
import { fingerprint, usbWebChannel, type UsbWebOpen } from "../../../shared/wire.js";
import {
    Packet,
    commandLimit,
    frame,
    jarLimit,
    mirrorPingMs,
    packets,
    videoLimit,
} from "../../../shared/usb-web.js";
import { runShell } from "../../../shared/shell.js";
import { mirrorPhone } from "../../../shared/mirror.js";
import scrcpy from "../../../server/scrcpy.json" with { type: "json" };
import type { UsbClient, UsbWebTarget } from "./usb-client.js";

// Only follow an invitation on the current USB control connection. The local
// receiver and tracker, not the remote peer, determine the ADB port and ID.
export class UsbWebClient {
    private channels = new Set<Socket>();

    constructor(
        private readonly usb: UsbClient,
        private readonly open: (name: string, ready: (stream: Socket) => void) => Socket,
    ) {}

    accept(offer: UsbWebOpen) {
        if (!offer || this.channels.size >= 6) return;
        const { id, bus, web, nonce } = offer;
        if (typeof id !== "string" || typeof nonce !== "string") return;
        const name = `usb-web:${id}:${nonce}`;
        if (!usbWebChannel.test(name)) return;
        const target = this.usb.webTarget(id, bus, web);
        if (!target || target.signal.aborted) return;
        const socket = this.open(name, stream => serve(stream, target));
        const stop = () => socket.destroy();
        this.channels.add(socket);
        target.signal.addEventListener("abort", stop, { once: true });
        socket.once("close", () => {
            target.signal.removeEventListener("abort", stop);
            this.channels.delete(socket);
        });
    }
}

function serve(socket: Socket, target: UsbWebTarget) {
    const session = new AbortController();
    const signal = AbortSignal.any([session.signal, target.signal]);
    const timer = setTimeout(() => socket.destroy(), 8000);
    let started = false;
    let control = false;
    let ready = false;
    let heartbeat: NodeJS.Timeout | undefined;
    let input: ((data: Buffer) => void) | undefined;
    socket.once("close", () => {
        clearTimeout(timer);
        clearTimeout(heartbeat);
        session.abort();
    });
    socket.once("end", () => session.abort());

    function finish(packet: Buffer) {
        if (signal.aborted || !socket.writable) return;
        socket.end(packet);
        session.abort();
    }
    function fail(reason: string) {
        finish(frame(Packet.Error, Buffer.from(reason)));
    }
    async function start(type: Packet, body: Buffer) {
        if (type === Packet.Shell) {
            if (!body.length || body.length > commandLimit) return socket.destroy();
            const command = new TextDecoder("utf8", { fatal: true }).decode(body);
            await target.verify(signal);
            signal.throwIfAborted();
            if (socket.destroyed) return;
            try {
                const { exit, output } = await runShell(
                    target.port,
                    target.transport,
                    command,
                    signal,
                );
                finish(frame(Packet.Shell, Buffer.from([exit]), Buffer.from(output)));
            } catch (error) {
                // runShell maps ADB and network failures to bounded public messages.
                fail(error instanceof Error ? error.message : "Android Shell 失败");
            }
            return;
        }
        if (type !== Packet.Mirror || !body.length || body[0] > 3) return socket.destroy();
        const jar = body.subarray(1);
        if (fingerprint(jar) !== scrcpy.sha256) return fail("scrcpy-server 校验失败");
        control = !!(body[0] & 1);
        // Outbound video cannot prove the server can still reach this socket.
        heartbeat = setTimeout(() => socket.destroy(), 3 * mirrorPingMs);
        await target.verify(signal);
        signal.throwIfAborted();
        if (socket.destroyed) return;
        mirrorPhone(
            {
                send(packet) {
                    if (
                        signal.aborted ||
                        !socket.writable ||
                        socket.writableLength > videoLimit ||
                        packet.length > videoLimit
                    )
                        throw Error("USB video backpressure");
                    if (packet[0] !== 0) ready = true;
                    socket.write(frame(Packet.Video, packet));
                },
                close: fail,
                onInput(listener) {
                    input = listener;
                    return () => {
                        input = undefined;
                    };
                },
            },
            target.port,
            target.transport,
            control,
            jar,
            !!(body[0] & 2),
            signal,
        );
    }
    packets(
        socket,
        () => (started ? 256 : jarLimit + 1),
        (type, body) => {
            if (!started) {
                started = true;
                clearTimeout(timer);
                void start(type, body).catch(() => fail("USB 设备已变化，请刷新后重试"));
            } else if (signal.aborted) socket.destroy();
            else if (type === Packet.Ping && heartbeat && !body.length) {
                if (!socket.writable || socket.writableLength > videoLimit) return socket.destroy();
                heartbeat.refresh();
                socket.write(frame(Packet.Pong));
            } else if (type === Packet.Input && control && ready && input) input(body);
            else socket.destroy();
        },
    );
}
