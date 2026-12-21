"use client";

import { useEffect, useRef, useState } from "react";
import { adminToken } from "./adminSession";
import { ScrcpyVideoCodecId, type ScrcpyMediaStreamPacket } from "@yume-chan/scrcpy";
import type { TinyH264Decoder } from "@yume-chan/scrcpy-decoder-tinyh264";
import type { WebCodecsVideoDecoder } from "@yume-chan/scrcpy-decoder-webcodecs";

function controls(canvas: HTMLCanvasElement, ws: WebSocket, signal: AbortSignal) {
    const send = (message: object) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };
    const point = (event: MouseEvent, clamp = false) => {
        const rect = canvas.getBoundingClientRect();
        const { width, height } = canvas;
        const scale = Math.min(rect.width / width, rect.height / height);
        if (!scale) return;
        const x = Math.floor((event.clientX - rect.left - rect.width / 2) / scale + width / 2);
        const y = Math.floor((event.clientY - rect.top - rect.height / 2) / scale + height / 2);
        if (!clamp && (x < 0 || y < 0 || x >= width || y >= height)) return;
        return {
            x: Math.max(0, Math.min(width - 1, x)),
            y: Math.max(0, Math.min(height - 1, y)),
            width,
            height,
        };
    };

    let pointer: number | undefined;
    let last: ReturnType<typeof point>;
    function release() {
        if (pointer === undefined) return;
        send({ type: "Up", ...last });
        const id = pointer;
        pointer = undefined;
        if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    }
    canvas.addEventListener(
        "pointerdown",
        event => {
            if (pointer !== undefined || !event.isPrimary) return;
            event.preventDefault();
            last = point(event);
            if (!last) return;
            canvas.focus({ preventScroll: true });
            if (event.button === 2) return send({ type: "key", key: "Escape" });
            if (event.button === 1) return send({ type: "key", key: "Home" });
            if (event.button !== 0) return;
            pointer = event.pointerId;
            canvas.setPointerCapture(pointer);
            send({ type: "Down", ...last });
        },
        { signal },
    );
    function drag(event: PointerEvent) {
        if (event.pointerId !== pointer) return;
        last = point(event, true) ?? last;
        if (event.type === "pointerup") release();
        else send({ type: "Move", ...last });
    }
    function cancel(event: PointerEvent) {
        if (event.pointerId === pointer) release();
    }
    canvas.addEventListener("pointermove", drag, { signal });
    canvas.addEventListener("pointerup", drag, { signal });
    canvas.addEventListener("pointercancel", cancel, { signal });
    canvas.addEventListener("lostpointercapture", cancel, { signal });
    signal.addEventListener("abort", release);
    canvas.addEventListener("blur", release, { signal });
    window.addEventListener("blur", release, { signal });
    canvas.addEventListener("contextmenu", event => event.preventDefault(), { signal });
    canvas.addEventListener(
        "wheel",
        event => {
            const position = point(event);
            if (!position || event.ctrlKey) return;
            event.preventDefault();
            send({
                type: "scroll",
                ...position,
                dx: Math.sign(event.deltaX),
                dy: -Math.sign(event.deltaY),
            });
        },
        { signal, passive: false },
    );
    canvas.addEventListener(
        "keydown",
        event => {
            if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
            const key = event.key;
            if (
                !/^([ -~]|Escape|Home|Enter|Backspace|Delete|Arrow(Left|Right|Up|Down))$/.test(key)
            ) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            send({ type: "key", key });
        },
        { signal },
    );
}

async function videoDecoder() {
    if (!document.createElement("canvas").getContext("2d")) return;
    if (typeof window.VideoDecoder?.isConfigSupported === "function") {
        try {
            const result = await VideoDecoder.isConfigSupported({
                codec: "avc1.42E01F",
                codedWidth: 1024,
                codedHeight: 576,
            });
            if (result.supported) return "webcodecs";
        } catch {
            // Some browsers expose the API but can't decode H.264.
        }
    }
    if (typeof Worker !== "undefined" && typeof WebAssembly !== "undefined") return "software";
}
export function BrowserCheck() {
    const [status, report] = useState("正在检测浏览器投屏能力…");
    useEffect(() => {
        void videoDecoder().then(mode => {
            if (!mode) report("浏览器不支持 H.264 解码或画布预览");
            else
                report(
                    `浏览器自检通过 · H.264 ${mode === "software" ? "软件解码" : "WebCodecs"} 和画布预览`,
                );
        });
    }, []);
    return <p role="status">{status}</p>;
}

export default function Mirror({
    id,
    control,
    owner,
    mobile = false,
}: {
    id: string;
    control: boolean;
    owner?: string;
    mobile?: boolean;
}) {
    const channel = useRef<WebSocket | null>(null);
    const [connected, setConnected] = useState(false);
    const [generation, retry] = useState(0);
    const ref = useRef<HTMLCanvasElement>(null);
    const [status, setStatus] = useState("正在连接预览…");

    useEffect(() => {
        const canvas = ref.current!;
        const session = new AbortController();
        const { signal } = session;
        let ws: WebSocket | undefined;
        let decoder: WebCodecsVideoDecoder | TinyH264Decoder | undefined;
        let ready = false;
        const timeout = window.setTimeout(() => stop("等待视频首帧超时"), 25_000);

        function stop(reason?: string) {
            if (signal.aborted) return;
            session.abort();
            window.clearTimeout(timeout);
            channel.current = null;
            setConnected(false);
            ws?.close();
            decoder?.dispose();
            canvas.width = 0;
            if (reason) setStatus(reason);
        }

        async function start() {
            const token = mobile ? sessionStorage.getItem("staff.mobile") : adminToken();
            if (!token) return stop("请重新登录");
            const mode = await videoDecoder();
            if (!mode) return stop("浏览器不支持 H.264 解码或画布预览");
            const url = new URL("/api/mirror", location.href);
            url.protocol = "ws:";
            if (mode === "software") url.searchParams.set("decoder", mode);
            url.searchParams.set("id", id);
            url.searchParams.set("control", control ? "1" : "0");
            if (control && owner) url.searchParams.set("owner", owner);
            function firstFrame() {
                if (ready || signal.aborted) return;
                ready = true;
                window.clearTimeout(timeout);
                setStatus("");
                if (control) {
                    controls(canvas, socket, signal);
                }
            }
            if (mode === "software") {
                const { TinyH264Decoder } = await import("@yume-chan/scrcpy-decoder-tinyh264");
                if (signal.aborted) return;
                const software = new TinyH264Decoder({ canvas });
                decoder = software;
                // Wait for actual pixels, not just SPS metadata, before accepting input.
                function checkFrame() {
                    if (signal.aborted) return;
                    if (software.framesRendered) firstFrame();
                    else requestAnimationFrame(checkFrame);
                }
                requestAnimationFrame(checkFrame);
            } else {
                const { WebCodecsVideoDecoder } =
                    await import("@yume-chan/scrcpy-decoder-webcodecs");
                if (signal.aborted) return;
                const context = canvas.getContext("2d", { alpha: false });
                if (!context) return stop("浏览器无法绘制预览");
                decoder = new WebCodecsVideoDecoder({
                    codec: ScrcpyVideoCodecId.H264,
                    renderer: {
                        setSize(width, height) {
                            if (canvas.width !== width) canvas.width = width;
                            if (canvas.height !== height) canvas.height = height;
                        },
                        draw(frame) {
                            context.drawImage(frame, 0, 0, canvas.width, canvas.height);
                            firstFrame();
                        },
                    },
                });
            }
            const socket = new WebSocket(url, (mobile ? "mobile." : "admin.") + token);
            ws = socket;
            socket.binaryType = "arraybuffer";
            if (control)
                socket.onopen = () => {
                    if (signal.aborted) return;
                    channel.current = socket;
                    setConnected(true);
                };
            socket.onclose = event => stop(event.reason || "预览已断开");
            socket.onerror = () => stop("预览连接失败，请检查管理会话和设备状态");

            const writer = decoder.writable.getWriter();
            const failed = () => stop("H.264 视频解码失败");
            void writer.closed.catch(failed);
            socket.onmessage = ({ data }) => {
                if (signal.aborted) return;
                if (!(data instanceof ArrayBuffer) || data.byteLength < 2) return failed();
                const tag = new Uint8Array(data)[0];
                if (tag > 2) return failed();
                const bytes = new Uint8Array(data, 1);
                const packet: ScrcpyMediaStreamPacket =
                    tag === 0
                        ? { type: "configuration", data: bytes }
                        : { type: "data", data: bytes, keyframe: tag === 1 };
                void writer.write(packet).catch(failed);
            };
        }
        setStatus("正在连接预览…");
        void start().catch(() => stop("无法初始化预览"));
        return () => stop();
    }, [id, control, owner, mobile, generation]);
    function navigation(key: string) {
        if (channel.current?.readyState === WebSocket.OPEN)
            channel.current.send(JSON.stringify({ type: "key", key }));
    }

    return (
        <>
            <div className="viewport">
                <canvas
                    ref={ref}
                    tabIndex={control ? 0 : undefined}
                    aria-label={control ? "设备控制（点击后可输入）" : "设备预览"}
                    style={{
                        display: "block",
                        width: "100%",
                        height: "100%",
                        objectFit: "contain",
                        touchAction: control ? "none" : "auto",
                    }}
                />
                {status && (
                    <div
                        role="status"
                        style={{
                            position: "absolute",
                            inset: 0,
                            display: "grid",
                            placeItems: "center",
                            padding: 8,
                            color: "#eee",
                            textAlign: "center",
                            fontSize: 13,
                        }}
                    >
                        <div>
                            {status}
                            {status !== "正在连接预览…" && (
                                <div>
                                    <button onClick={() => retry(generation + 1)}>重新连接</button>
                                </div>
                            )}
                        </div>
                    </div>
                )}
            </div>
            {control && (
                <div role="group" className="keyBar" aria-label="手机导航">
                    <button disabled={!connected} onClick={() => channel.current?.send("wake")}>
                        唤醒
                    </button>
                    <button disabled={!connected} onClick={() => channel.current?.send("swipe")}>
                        上滑
                    </button>
                    <button disabled={!!status} onClick={() => navigation("Escape")}>
                        返回
                    </button>
                    <button disabled={!!status} onClick={() => navigation("Home")}>
                        主页
                    </button>
                    <button disabled={!!status} onClick={() => navigation("Recents")}>
                        最近任务
                    </button>
                    <button disabled={!!status} onClick={() => navigation("Power")}>
                        电源
                    </button>
                </div>
            )}
        </>
    );
}
