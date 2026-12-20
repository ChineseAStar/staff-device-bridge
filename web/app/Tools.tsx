import { useState } from "react";
import type { ToolConfig, ToolName, ToolsView } from "../../shared/tools";

const names = { adb: "ADB", fastboot: "Fastboot", scrcpy: "scrcpy-server" };
const keys = Object.keys(names) as ToolName[];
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
                headers: { Authorization: `Bearer ${sessionStorage.getItem("staff.admin")}` },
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
                            setMsg("设置已保存并应用。");
                        }
                    } finally {
                        setBusy(false);
                    }
                }}
            >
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
                                        value={mode}
                                        onChange={e => {
                                            const how = e.target.value;
                                            const next = new Set(manual);
                                            if (how === "manual") next.add(key);
                                            else next.delete(key);
                                            setManual(next);
                                            change(
                                                key,
                                                how === "disabled"
                                                    ? false
                                                    : how === "manual"
                                                      ? path
                                                      : "",
                                            );
                                        }}
                                    >
                                        <option value="auto">自动识别</option>
                                        <option value="manual" disabled={limited && !path}>
                                            手动指定
                                        </option>
                                        {key !== "adb" && <option value="disabled">禁用</option>}
                                    </select>
                                </label>
                                {mode === "manual" && (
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
                        {busy ? "正在处理…" : "保存并应用"}
                    </button>
                    <span role="status">{msg}</span>
                </div>
            </form>
        </section>
    );
}
