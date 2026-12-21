import { adminHeaders } from "./adminSession";
import { useState } from "react";
import {
    toolSide,
    type AdbSide,
    type ToolConfig,
    type ToolName,
    type ToolsView,
} from "../../shared/tools";

const names = { adb: "ADB", fastboot: "Fastboot", scrcpy: "scrcpy-server" };
const keys = Object.keys(names) as ToolName[];
const systems = { wsl: "WSL", windows: "Windows" };
const sides: AdbSide[] = ["wsl", "windows"];
export default function Tools({
    tools,
    limited,
    save,
}: {
    tools: ToolsView;
    limited: boolean;
    save: (config: ToolConfig) => Promise<boolean>;
}) {
    const [draft, setDraft] = useState<ToolConfig>(tools.config);
    const [detected, setDetected] = useState<ToolsView>();
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState("");
    const [manual, setManual] = useState(() => new Set(keys.filter(key => tools.config[key])));
    const sources = (detected ?? tools).sources;
    const sourceOf = (path: string) =>
        path && sources ? sides.find(side => sources[side].path === path) : undefined;
    const savedSide = tools.config.adb && toolSide(tools.config.adb);
    const selectedSide = sourceOf(draft.adb);
    const switching =
        sources &&
        !tools.resolved.adb.locked &&
        draft.adb &&
        toolSide(draft.adb) !== sources.active;
    function change(key: ToolName, value: string | false) {
        setMsg("");
        setDraft(old => ({ ...old, [key]: value }));
    }
    async function detect() {
        setBusy(true);
        setMsg("");
        try {
            const response = await fetch("/api/detect", {
                method: "POST",
                headers: adminHeaders(),
                signal: AbortSignal.timeout(18000),
            });
            if (!response.ok) throw Error();
            setDetected(await response.json());
            setMsg("已重新检测已保存的配置，点击保存应用检测结果。");
        } catch {
            setMsg("检测失败，请检查管理连接。");
        } finally {
            setBusy(false);
        }
    }
    return (
        <section>
            <div className="row sectionTitle">
                <h2>工具设置</h2>
                <button disabled={busy} onClick={detect}>
                    重新检测
                </button>
            </div>
            <p>
                路径指向接手机的电脑。自动识别会查找 PATH 和 Android SDK。
                {limited ? "局域网体验只允许选用此电脑已检测的工具。" : ""}
            </p>
            <form
                onSubmit={async e => {
                    e.preventDefault();
                    if (busy) return;
                    setBusy(true);
                    setMsg("");
                    try {
                        if (await save(draft)) {
                            setDetected(undefined);
                            setMsg(
                                switching
                                    ? "已保存。请在 WSL 中重启 Staff Device Server 切换 ADB。"
                                    : sources && !draft.adb
                                      ? "已保存。下次启动时自动选择 ADB 来源。"
                                      : "设置已保存并应用。",
                            );
                        }
                    } finally {
                        setBusy(false);
                    }
                }}
            >
                {sources && (
                    <article>
                        <div className="row">
                            <strong>ADB 来源 · WSL 互操作</strong>
                            <span className="tag ok">当前：{systems[sources.active]}</span>
                        </div>
                        {sides.map(side => {
                            const info = sources[side];
                            return (
                                <div key={side}>
                                    <p>
                                        <strong>{systems[side]}</strong> ·{" "}
                                        {info.unavailable
                                            ? "无法检测"
                                            : info.online === null
                                              ? "ADB 服务未响应"
                                              : `在线 ${info.online} 台`}{" "}
                                        {info.version && `· ${info.version}`}
                                    </p>
                                    <code>{info.path || "未找到可执行文件"}</code>
                                </div>
                            );
                        })}
                        {sources.windows.unavailable && (
                            <p>请检查 WSL 互操作和 Windows 的 node.exe（Node.js 24+）。</p>
                        )}
                        <small>
                            设备数为检测时的快照。自动模式优先选择唯一有在线设备的一侧，两边都有设备时优先
                            WSL。切换系统后请从 WSL 重启 Server，使用对应系统的网卡地址。手动指定的
                            ADB 路径在目标系统启动时检查，Fastboot 也需匹配该系统，建议自动识别。
                        </small>
                        {!tools.resolved.adb.locked &&
                            savedSide &&
                            savedSide !== sources.active && (
                                <p role="status">待重启切换至 {systems[savedSide]} ADB</p>
                            )}
                    </article>
                )}
                <div className="toolGrid">
                    {keys.map(key => {
                        const { path, version, locked } = (detected ?? tools).resolved[key];
                        const value = draft[key];
                        const mode =
                            value === false ? "disabled" : manual.has(key) ? "manual" : "auto";
                        const name = names[key];
                        return (
                            <article key={key}>
                                <div className="row">
                                    <strong>{name}</strong>
                                    <span className={path ? "tag ok" : "tag"}>
                                        {locked
                                            ? "启动参数或环境变量指定"
                                            : path
                                              ? "已检测"
                                              : tools.config[key] === false
                                                ? "已禁用"
                                                : "未找到"}
                                    </span>
                                </div>
                                <p className="toolVersion">{version || "暂无版本信息"}</p>
                                <code>{path || "未检测到文件"}</code>
                                <label>
                                    查找方式
                                    <select
                                        aria-label={name + " 查找方式"}
                                        disabled={busy || locked}
                                        value={key === "adb" && selectedSide ? selectedSide : mode}
                                        onChange={e => {
                                            const how = e.target.value;
                                            const next = new Set(manual);
                                            if (
                                                key === "adb" &&
                                                sources &&
                                                (how === "windows" || how === "wsl")
                                            ) {
                                                next.delete(key);
                                                setManual(next);
                                                change(key, sources[how].path);
                                                return;
                                            }
                                            if (how === "manual") next.add(key);
                                            else next.delete(key);
                                            setManual(next);
                                            change(
                                                key,
                                                how === "disabled"
                                                    ? false
                                                    : how === "manual"
                                                      ? key === "adb" && sources
                                                          ? ""
                                                          : path
                                                      : "",
                                            );
                                        }}
                                    >
                                        <option value="auto">自动识别</option>
                                        {key === "adb" &&
                                            sources &&
                                            sides.map(side => (
                                                <option
                                                    key={side}
                                                    value={side}
                                                    disabled={!sources[side].path}
                                                >
                                                    固定使用 {systems[side]} ADB
                                                </option>
                                            ))}
                                        <option value="manual" disabled={limited && !path}>
                                            手动指定
                                        </option>
                                        {key !== "adb" && <option value="disabled">禁用</option>}
                                    </select>
                                </label>
                                {mode === "manual" && !(key === "adb" && selectedSide) && (
                                    <label>
                                        文件路径
                                        <input
                                            required
                                            aria-label={name + " 文件路径"}
                                            readOnly={limited || locked}
                                            disabled={busy}
                                            value={value || ""}
                                            onChange={e => change(key, e.target.value)}
                                            placeholder="可执行文件的绝对路径"
                                        />
                                    </label>
                                )}
                                <small>
                                    {key === "adb"
                                        ? "服务端使用此工具发现和连接手机。"
                                        : key === "fastboot"
                                          ? "仅支持 USB 设备，需单独授权。禁用将清除已有 Fastboot 授权。"
                                          : "默认使用内置的 scrcpy-server 3.3.3。"}
                                </small>
                            </article>
                        );
                    })}
                </div>
                <div className="actions">
                    <button className="primary" disabled={busy}>
                        {busy ? "正在处理…" : switching ? "保存，下次启动生效" : "保存并应用"}
                    </button>
                    <span role="status">{msg}</span>
                </div>
            </form>
        </section>
    );
}
