import { AdbServerClient, type Adb } from "@yume-chan/adb";
import { AdbServerNodeTcpConnector } from "@yume-chan/adb-server-node-tcp";
import { AdbScrcpyClient, AdbScrcpyOptions3_3_3 } from "@yume-chan/adb-scrcpy";
import {
    AndroidAvcProfile,
    ScrcpyCodecOptions,
    AndroidKeyCode,
    AndroidKeyEventAction,
    AndroidMotionEventAction,
    ScrcpyInstanceId,
    ScrcpyPointerId,
    type ScrcpyControlMessageWriter,
} from "@yume-chan/scrcpy";
import { ReadableStream, WritableStream } from "@yume-chan/stream-extra";
import { WebSocket, type RawData } from "ws";

// adb.close() only covers established services, not pending handshakes or forward retries.
class SessionConnector extends AdbServerNodeTcpConnector {
    constructor(
        port: number,
        private readonly signal: AbortSignal,
    ) {
        super({ host: "127.0.0.1", port });
    }

    override connect(options?: AdbServerClient.ServerConnectionOptions) {
        this.signal.throwIfAborted();
        const signal =
            options?.signal instanceof AbortSignal
                ? AbortSignal.any([this.signal, options.signal])
                : this.signal;
        return super.connect({ unref: options?.unref ?? false, signal });
    }
}

const keys = new Map<string, AndroidKeyCode>([
    ["Escape", AndroidKeyCode.AndroidBack],
    ["Home", AndroidKeyCode.AndroidHome],
    ["Recents", AndroidKeyCode.AndroidAppSwitch],
    ["Power", AndroidKeyCode.Power],
    ["Enter", AndroidKeyCode.Enter],
    ["Backspace", AndroidKeyCode.Backspace],
    ["Delete", AndroidKeyCode.Delete],
    ["ArrowLeft", AndroidKeyCode.ArrowLeft],
    ["ArrowRight", AndroidKeyCode.ArrowRight],
    ["ArrowUp", AndroidKeyCode.ArrowUp],
    ["ArrowDown", AndroidKeyCode.ArrowDown],
]);

function pixel(value: unknown, size: number): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < size;
}

async function input(
    writer: ScrcpyControlMessageWriter,
    video: { width: number; height: number },
    data: Buffer,
) {
    let message: unknown;
    try {
        message = JSON.parse(data.toString());
    } catch {
        return;
    }
    if (!message || typeof message !== "object") return;
    const { type, key, x, y, width, height, dx, dy } = message as Record<string, unknown>;
    if (type === "key" && typeof key === "string") {
        if (/^[ -~]$/.test(key)) return writer.injectText(key);
        const keyCode = keys.get(key);
        if (keyCode === undefined) return;
        const event = { keyCode, repeat: 0, metaState: 0 } as const;
        await Promise.all([
            writer.injectKeyCode({ ...event, action: AndroidKeyEventAction.Down }),
            writer.injectKeyCode({ ...event, action: AndroidKeyEventAction.Up }),
        ]);
        return;
    }

    // Reject coordinates from a stale frame after rotation instead of rescaling on a new screen.
    if (width !== video.width || height !== video.height) return;
    if (!pixel(x, width) || !pixel(y, height)) return;
    const point = { pointerX: x, pointerY: y, videoWidth: width, videoHeight: height, buttons: 0 };
    if (type === "scroll") {
        if (typeof dx !== "number" || typeof dy !== "number") return;
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) return;
        return writer.injectScroll({ ...point, scrollX: dx, scrollY: dy });
    }
    if (type !== "Down" && type !== "Move" && type !== "Up") return;
    return writer.injectTouch({
        ...point,
        action: AndroidMotionEventAction[type],
        actionButton: 0,
        pointerId: ScrcpyPointerId.Finger,
        pressure: type === "Up" ? 0 : 1,
    });
}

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
    const session = new AbortController();
    const { signal } = session;
    let adb: Adb | undefined;
    let client: AdbScrcpyClient<AdbScrcpyOptions3_3_3<true>> | undefined;
    let failure = "无法连接指定的 ADB 设备";
    const timeout = setTimeout(() => stop("预览启动超时"), 20_000);

    function stop(reason: string) {
        if (signal.aborted) return;
        clearTimeout(timeout);
        session.abort();
        void client?.close().catch(() => {});
        void adb?.close().catch(() => {});
        if (ws.readyState === WebSocket.OPEN) ws.close(1011, reason);
    }
    access.addEventListener("abort", () => stop("预览已关闭"), { signal });
    ws.once("close", () => stop("预览已关闭"));
    ws.on("error", () => stop("预览连接异常"));

    async function start() {
        if (access.aborted || ws.readyState !== WebSocket.OPEN) return stop("预览已关闭");
        if (!Number.isSafeInteger(transportId) || transportId <= 0) {
            return stop("无效的 ADB transport ID");
        }
        const server = new AdbServerClient(new SessionConnector(adbPort, signal));
        adb = await server.createAdb({ transportId: BigInt(transportId) });
        if (signal.aborted) return adb.close();
        if (ws.readyState !== WebSocket.OPEN) return stop("预览已关闭");
        const disconnected = () => stop("ADB 设备已断开");
        void adb.disconnected.then(disconnected, disconnected);

        failure = "无法推送 scrcpy-server";
        const scid = ScrcpyInstanceId.random();
        const remote = `/data/local/tmp/staff-scrcpy-${scid.value}.jar`;
        await AdbScrcpyClient.pushServer(adb, ReadableStream.from([Buffer.from(jar)]), remote);
        if (signal.aborted || ws.readyState !== WebSocket.OPEN) return stop("预览已关闭");

        failure = "启动失败，请检查 scrcpy-server 3.3.3 和设备编码支持";
        const options = new AdbScrcpyOptions3_3_3({
            scid,
            tunnelForward: true,
            cleanup: true,
            control: control === true,
            powerOn: control,
            audio: false,
            clipboardAutosync: false,
            video: true,
            videoCodec: "h264",
            // HTTP browsers without WebCodecs decode Baseline in a worker.
            videoCodecOptions: software
                ? new ScrcpyCodecOptions({ profile: AndroidAvcProfile.Baseline })
                : undefined,
            maxSize: 1024,
            maxFps: 24,
            videoBitRate: 2_000_000,
        });
        client = await AdbScrcpyClient.start(adb, remote, options);
        const exited = () => stop("scrcpy-server 已退出");
        void client.exited.then(exited, exited);
        void client.output.pipeTo(new WritableStream(), { signal }).catch(exited);
        if (signal.aborted) {
            void client.videoStream.catch(() => {});
            return client.close();
        }
        const video = await client.videoStream;
        if (signal.aborted) return;
        if (ws.readyState !== WebSocket.OPEN) return stop("预览已关闭");
        const writer = client.controller;
        if (control === true) {
            if (!writer) return stop("设备控制通道不可用");
            let pending = 0;
            const onMessage = (data: RawData, binary: boolean) => {
                if (ws.readyState !== WebSocket.OPEN || binary) return;
                if (!Buffer.isBuffer(data) || data.length > 256) return;
                if (pending >= 64) return stop("设备控制通道拥堵");
                pending++;
                void input(writer, video, data).then(
                    () => pending--,
                    () => stop("设备输入失败"),
                );
            };
            ws.on("message", onMessage);
            signal.addEventListener("abort", () => ws.off("message", onMessage));
        }

        failure = "设备视频流中断";
        await video.stream.pipeTo(
            new WritableStream({
                write(packet) {
                    contact?.();
                    if (ws.readyState !== WebSocket.OPEN) return stop("预览已关闭");
                    if (ws.bufferedAmount > 2 * 1024 * 1024) return stop("预览连接拥堵");
                    // One H.264 packet per message: configuration (0), key frame (1), delta (2).
                    const frame = Buffer.allocUnsafe(1 + packet.data.byteLength);
                    if (packet.type === "configuration") frame[0] = 0;
                    else {
                        clearTimeout(timeout);
                        frame[0] = packet.keyframe ? 1 : 2;
                    }
                    frame.set(packet.data, 1);
                    ws.send(frame);
                },
            }),
            { signal },
        );
        stop(failure);
    }
    void start().catch(() => stop(failure));
}
