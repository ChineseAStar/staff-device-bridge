import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import type { MirrorPeer } from "../shared/mirror.js";
import {
    Packet,
    frame,
    packets,
    mirrorPingMs,
    outputLimit,
    videoLimit,
} from "../shared/usb-web.js";
import type { ShellDispatch } from "../shared/shell.js";
import type { UsbWebOpen } from "../shared/wire.js";

export interface UsbWebRoute {
    id: string;
    bus: string;
    web: string;
    // Separate public generation for browser forms. Neither this value nor a
    // feedback message grants access without a live, approved Android export.
    generation: string;
    signal: AbortSignal;
}

type Invitation = {
    route: UsbWebRoute;
    start: (socket: Socket) => void;
};

// Reserve a separate allowance on the bridge listener for all USB web jobs.
export const usbWebCapacity = 32;
let total = 0;
export class UsbShellUnconfirmed extends Error {}

// Owned by one control lease. Keep video and command bytes off the heartbeat
// stream, and consume each invitation before writing any operation to it.
export class UsbWeb {
    private waiting = new Map<string, Invitation>();
    private count = 0;
    constructor(private readonly control: Socket) {}

    // Dashboard samples should leave room for manual operations, including
    // screen writes that require several successive connections.
    get canSample() {
        return this.count < 2 && total < usbWebCapacity / 2;
    }

    accept(id: string, nonce: string, current: UsbWebRoute | undefined, socket: Socket) {
        const job = this.waiting.get(nonce);
        if (!job || job.route !== current || current.id !== id || current.signal.aborted)
            return socket.destroy();
        this.waiting.delete(nonce);
        job.start(socket);
    }

    private connect(
        route: UsbWebRoute,
        signal: AbortSignal,
        start: (socket: Socket) => void,
        failed: (reason: string) => void,
        valid?: () => boolean,
    ) {
        if (signal.aborted || route.signal.aborted || !this.control.writable)
            return failed("USB 设备已断开");
        if (valid && !valid()) return failed("管理会话已结束");
        if (this.count >= 6 || total >= usbWebCapacity || this.control.writableLength > 64 * 1024)
            return failed("USB 网页通道忙，请稍后重试");
        const nonce = randomBytes(16).toString("hex");
        const { id, bus, web } = route;
        const usbOpen: UsbWebOpen = { id, bus, web, nonce };
        const cancel = () => stop("USB 网页操作已停止");
        const timeout = setTimeout(() => stop("USB 客户端连接超时"), 6000);
        let stream: Socket | undefined;
        let done = false;
        const stop = (error?: string) => {
            if (done) return;
            done = true;
            clearTimeout(timeout);
            signal.removeEventListener("abort", cancel);
            route.signal.removeEventListener("abort", cancel);
            this.waiting.delete(nonce);
            this.count--;
            total--;
            stream?.destroy();
            if (error) failed(error);
        };
        this.count++;
        total++;
        signal.addEventListener("abort", cancel, { once: true });
        route.signal.addEventListener("abort", cancel, { once: true });
        this.waiting.set(nonce, {
            route,
            start: socket => {
                stream = socket;
                if (!this.control.writable || (valid && !valid())) return cancel();
                clearTimeout(timeout);
                socket.once("close", () => stop("USB 客户端通道已断开"));
                start(socket);
            },
        });
        this.control.write(JSON.stringify({ usbOpen }) + "\n");
        return stop;
    }

    shell(
        route: UsbWebRoute,
        command: string,
        access: AbortSignal,
        valid?: () => boolean,
        dispatch: ShellDispatch = { sent: false },
    ) {
        const start = performance.now();
        const signal = AbortSignal.any([access, AbortSignal.timeout(30000)]);
        return new Promise<{ output: string; exit: number; elapsed: number }>((resolve, reject) => {
            const stop = this.connect(
                route,
                signal,
                socket => {
                    packets(
                        socket,
                        () => outputLimit * 3 + 1,
                        (type, body) => {
                            if (type === Packet.Error) return stop?.(message(body));
                            if (type !== Packet.Shell || body.length < 1) return socket.destroy();
                            stop?.();
                            resolve({
                                output: body.toString("utf8", 1),
                                exit: body[0],
                                elapsed: Math.round(performance.now() - start),
                            });
                        },
                    );
                    dispatch.sent = true;
                    socket.write(frame(Packet.Shell, Buffer.from(command)));
                },
                reason =>
                    reject(
                        dispatch.sent
                            ? new UsbShellUnconfirmed(
                                  `${reason}。未收到退出码，命令可能已执行，请先核对手机状态。`,
                              )
                            : Error(`${reason}，未下发本次命令`),
                    ),
                valid,
            );
        });
    }

    mirror(
        route: UsbWebRoute,
        peer: MirrorPeer,
        control: boolean,
        jar: Buffer,
        software: boolean,
        signal: AbortSignal,
        valid?: () => boolean,
    ) {
        let unsubscribe: (() => void) | undefined;
        let heartbeat: NodeJS.Timeout | undefined;
        const timer = setTimeout(() => stop?.("USB 投屏启动超时"), 24000);
        const stop = this.connect(
            route,
            signal,
            socket => {
                let waiting = false;
                heartbeat = setInterval(() => {
                    if (waiting || !socket.writable) return stop?.("USB 投屏连接超时");
                    waiting = true;
                    socket.write(frame(Packet.Ping));
                }, mirrorPingMs);
                const sendInput = (data: Buffer) => {
                    if (valid && !valid()) return stop?.("登录已失效");
                    if (data.length > 256 || socket.destroyed) return;
                    if (socket.writableLength > 128 * 1024) return stop?.("USB 控制通道拥堵");
                    socket.write(frame(Packet.Input, data));
                };
                let ready = false;
                packets(
                    socket,
                    () => videoLimit,
                    (type, body) => {
                        if (type === Packet.Pong && waiting && !body.length) {
                            waiting = false;
                            return;
                        }
                        if (type === Packet.Error) return stop?.(message(body));
                        if (type !== Packet.Video || body.length < 2 || body[0] > 2)
                            return socket.destroy();
                        if (!ready && body[0] !== 0) {
                            ready = true;
                            clearTimeout(timer);
                            if (control) unsubscribe = peer.onInput(sendInput);
                        }
                        peer.send(body);
                    },
                );
                socket.write(
                    frame(
                        Packet.Mirror,
                        Buffer.from([Number(control) + 2 * Number(software)]),
                        jar,
                    ),
                );
            },
            reason => {
                clearTimeout(timer);
                clearInterval(heartbeat);
                unsubscribe?.();
                peer.close(reason);
            },
            valid,
        );
    }
}

// WebSocket close reasons have a 123-byte limit; never relay unbounded text.
function message(data: Buffer) {
    const text = data.toString();
    return text && Buffer.byteLength(text) <= 120 && !/\p{Cc}/u.test(text)
        ? text
        : "USB 网页操作失败";
}
