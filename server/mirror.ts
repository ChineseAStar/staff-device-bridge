import { WebSocket, type RawData } from "ws";
import { mirrorPhone, type MirrorPeer } from "../shared/mirror.js";

export function mirror(
    ws: WebSocket,
    adbPort: number,
    transportId: number,
    control: boolean,
    jar: Buffer,
    software: boolean,
    access: AbortSignal,
    contact?: () => void,
): void {
    withMirrorPeer(ws, access, (peer, signal) => {
        mirrorPhone(peer, adbPort, transportId, control, jar, software, signal, contact);
    });
}

export function withMirrorPeer(
    ws: WebSocket,
    access: AbortSignal,
    start: (peer: MirrorPeer, signal: AbortSignal) => void,
): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const session = new AbortController();
    const { signal } = session;
    const closed = () => close("预览已关闭");
    const failed = () => close("预览连接异常");
    function close(reason: string) {
        if (signal.aborted) return;
        session.abort();
        ws.off("close", closed);
        ws.off("error", failed);
        if (ws.readyState === WebSocket.OPEN) ws.close(1011, reason);
    }
    if (access.aborted) return closed();
    access.addEventListener("abort", closed, { signal });
    ws.once("close", closed);
    ws.once("error", failed);

    const peer: MirrorPeer = {
        send(packet) {
            if (signal.aborted || ws.readyState !== WebSocket.OPEN) return closed();
            if (ws.bufferedAmount > 2 * 1024 * 1024) throw Error("预览连接拥堵");
            ws.send(packet);
        },
        close,
        onInput(listener) {
            const receive = (data: RawData, binary: boolean) => {
                if (ws.readyState === WebSocket.OPEN && !binary && Buffer.isBuffer(data))
                    listener(data);
            };
            const off = () => {
                ws.off("message", receive);
                signal.removeEventListener("abort", off);
            };
            if (!signal.aborted) {
                ws.on("message", receive);
                signal.addEventListener("abort", off);
            }
            return off;
        },
    };
    try {
        start(peer, signal);
    } catch {
        failed();
    }
}
