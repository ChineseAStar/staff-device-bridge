import { useEffect, useRef, useState } from "react";
import type { DeviceView } from "../../shared/admin";
import { adminHeaders } from "./adminSession";

const shortcuts = [
    ["设备型号", "getprop ro.product.model"],
    ["系统版本", "getprop ro.build.version.release"],
    ["屏幕尺寸", "wm size"],
    ["电池信息", "dumpsys battery"],
    ["运行时间", "uptime"],
];
const warning = "此手机已分配给客户端。执行命令会中断该手机的远端通道，可能影响正在运行的测试。";
type Result = { output: string; exit: number; elapsed: number };

export default function Terminal({ d }: { d: DeviceView }) {
    if (d.state !== "device") return null;
    return <ShellDialog key={d.id} d={d} />;
}

function ShellDialog({ d }: { d: DeviceView }) {
    const panel = useRef<HTMLDialogElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const output = useRef<HTMLTextAreaElement>(null);
    const active = useRef<AbortController | null>(null);
    const [draft, edit] = useState("");
    const [history, remember] = useState<string[]>([]);
    const [running, setRunning] = useState(false);
    const [result, setResult] = useState<Result>();
    const [error, fail] = useState("");
    const [copied, setCopied] = useState("");
    const command = draft.trimStart().replace(/^adb\s+shell(?:\s+|$)/, "");
    const disabled = running || !!d.controlled;

    useEffect(() => () => active.current?.abort(), []);

    function fill(value: string) {
        edit(value);
        input.current?.focus();
    }
    function clear() {
        fill("");
        remember([]);
        setResult(undefined);
        setCopied("");
        fail("");
    }
    async function copy() {
        const area = output.current;
        if (!area) return;
        area.focus();
        area.select();
        try {
            if (navigator.clipboard) await navigator.clipboard.writeText(area.value);
            else if (!document.execCommand("copy")) throw Error();
            setCopied("已复制");
        } catch {
            setCopied("请手动复制选中的输出");
        }
    }
    async function run() {
        if (disabled || active.current || !command) return;
        if (command.includes("\0") || new TextEncoder().encode(command).length > 4096) {
            fail("请输入有效的 Shell 命令（最多 4096 字节）");
            return;
        }
        if (d.occupant && !confirm(`${warning}\n确认在 ${d.serial} 上执行本次命令？`)) return;

        const controller = new AbortController();
        active.current = controller;
        setRunning(true);
        setResult(undefined);
        setCopied("");
        fail("");
        remember(list => [draft, ...list.filter(item => item !== draft)].slice(0, 20));
        const { signal } = controller;
        const timer = window.setTimeout(() => controller.abort("timeout"), 35_000);
        try {
            const response = await fetch("/api/shell", {
                method: "POST",
                headers: { ...adminHeaders(), "Content-Type": "application/json" },
                body: JSON.stringify({ device: d.id, owner: d.occupant, command }),
                redirect: "error",
                signal,
            });
            if (!response.ok) {
                fail((await response.text()) || "Shell 请求失败");
                return;
            }
            const data: Result = await response.json();
            if (
                typeof data.output !== "string" ||
                !Number.isInteger(data.exit) ||
                !Number.isFinite(data.elapsed)
            )
                throw Error();
            signal.throwIfAborted();
            setResult(data);
        } catch {
            if (signal.reason === "timeout") fail("请求超时，手机上的命令可能仍在运行。");
            else if (signal.aborted) fail("已停止请求，手机上的命令可能仍在运行。");
            else fail("未收到有效响应，请检查管理连接和手机状态。");
        } finally {
            clearTimeout(timer);
            active.current = null;
            setRunning(false);
        }
    }

    return (
        <>
            <button
                type="button"
                disabled={disabled}
                aria-haspopup="dialog"
                onClick={() => {
                    panel.current?.showModal();
                    input.current?.focus();
                }}
            >
                ADB 终端
            </button>
            <dialog
                ref={panel}
                aria-label="ADB 终端"
                onClose={() => active.current?.abort()}
                style={{
                    width: 720,
                    border: "1px solid #dce1e8",
                    borderRadius: 12,
                    color: "inherit",
                }}
            >
                <div className="row">
                    <strong>ADB 终端 · {d.alias || d.model || "Android"}</strong>
                    <button type="button" onClick={() => panel.current?.close()}>
                        关闭
                    </button>
                </div>
                <small>
                    {d.remote ? "远程 ADB" : "USB"} · {d.serial} · {d.id.slice(0, 8)}
                </small>
                <small>每次在手机上独立运行一条非交互命令，限 30 秒、256 KiB 输出。</small>
                {d.occupant && <p role="alert">{warning}</p>}
                {d.controlled && !running && <p role="alert">设备控制中，暂时无法执行命令。</p>}
                <div className="filters">
                    {shortcuts.map(([label, value]) => (
                        <button
                            key={value}
                            type="button"
                            title={`填入 ${value}`}
                            disabled={disabled}
                            onClick={() => fill(value)}
                        >
                            {label}
                        </button>
                    ))}
                </div>
                {!!history.length && (
                    <select
                        aria-label="命令历史"
                        disabled={disabled}
                        value=""
                        onChange={e => fill(e.target.value)}
                    >
                        <option value="" disabled>
                            命令历史（仅内存，最近 20 条）
                        </option>
                        {history.map(item => (
                            <option key={item} value={item}>
                                {item}
                            </option>
                        ))}
                    </select>
                )}
                <form
                    onSubmit={e => {
                        e.preventDefault();
                        void run();
                    }}
                >
                    <label>
                        Shell 命令（可省略 adb shell 前缀）
                        <input
                            ref={input}
                            autoComplete="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            style={{ fontFamily: "monospace" }}
                            placeholder="如 getprop ro.product.model"
                            value={draft}
                            disabled={disabled}
                            onChange={e => edit(e.target.value)}
                        />
                    </label>
                    <div className="actions">
                        <button className="primary" disabled={disabled || !command}>
                            {running ? "运行中…" : "运行"}
                        </button>
                        {running && (
                            <button type="button" onClick={() => active.current?.abort()}>
                                停止运行
                            </button>
                        )}
                        <button type="button" disabled={running} onClick={clear}>
                            清空命令、历史和输出
                        </button>
                    </div>
                </form>
                {error && <p role="alert">{error}</p>}
                {result && (
                    <>
                        <div className="row actions">
                            <span className={result.exit === 0 ? "tag ok" : "tag"} role="status">
                                退出码 {result.exit} · {result.elapsed} ms
                            </span>
                            <div className="row">
                                <span role="status">{copied}</span>
                                <button type="button" disabled={!result.output} onClick={copy}>
                                    复制输出
                                </button>
                            </div>
                        </div>
                        <textarea
                            ref={output}
                            aria-label="命令输出"
                            readOnly
                            rows={10}
                            value={result.output}
                            placeholder="无输出"
                            style={{
                                background: "#182230",
                                color: "#f6f8fa",
                                fontFamily: "monospace",
                            }}
                        />
                    </>
                )}
            </dialog>
        </>
    );
}
