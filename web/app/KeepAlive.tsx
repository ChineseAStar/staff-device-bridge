import { useState } from "react";
import type { Action, ConnectionPolicy, DeviceView } from "../../shared/admin";

type Submit = (action: Action) => Promise<boolean>;

function duration(since?: number) {
    if (since === undefined) return "—";
    const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
    const minutes = Math.floor(seconds / 60);
    if (!minutes) return `${seconds} 秒`;
    if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
    return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

const intervalInput = { type: "number", min: 30, max: 86400, step: 1 };
function validInterval(value: number) {
    return Number.isInteger(value) && value >= intervalInput.min && value <= intervalInput.max;
}

export function KeepAlive({ d, submit }: { d: DeviceView; submit: Submit }) {
    const info = d.connection;
    // Only override edited fields. Polls and batch changes can still update the rest.
    const [keep, setKeep] = useState<boolean>();
    const [interval, setSeconds] = useState<string>();
    const [reconnect, setReconnect] = useState<boolean>();
    const [status, setStatus] = useState<"saving" | "saved" | "pinging">();
    if (!info) return null;
    const busy = status === "saving" || status === "pinging";
    const seconds = Number(interval ?? info.interval);
    const policy: Partial<ConnectionPolicy> = {};
    if (keep !== undefined && keep !== info.keepAlive) policy.keepAlive = keep;
    if (seconds !== info.interval) policy.interval = seconds;
    if (reconnect !== undefined && reconnect !== info.autoReconnect)
        policy.autoReconnect = reconnect;
    const canSave = !busy && validInterval(seconds) && Object.keys(policy).length > 0;
    return (
        <section className="access">
            <strong>远程 ADB 保活</strong>
            <small>
                闲置时关闭保活会暂停周期检测。已分配设备仍检查就绪状态，自动重连独立生效。
            </small>
            <div className="meta">
                <span>
                    最近通信{" "}
                    {info.lastContact === undefined
                        ? "—"
                        : new Date(info.lastContact).toLocaleString("zh-CN", { hour12: false })}
                </span>
                <span>检测耗时 {info.latency === undefined ? "—" : `${info.latency} ms`}</span>
                <span>在线时长 {duration(info.onlineSince)}</span>
                <span>重连次数 {info.reconnects}</span>
            </div>
            {info.failed && <small role="status">最近一次检测失败</small>}
            <form
                onChange={() => setStatus(undefined)}
                onSubmit={async e => {
                    e.preventDefault();
                    if (!canSave) return;
                    setStatus("saving");
                    const saved = await submit({ op: "connection", devices: [d.id], policy });
                    if (saved) {
                        setKeep(undefined);
                        setSeconds(undefined);
                        setReconnect(undefined);
                    }
                    setStatus(saved ? "saved" : undefined);
                }}
            >
                <label>
                    <input
                        type="checkbox"
                        checked={keep ?? info.keepAlive}
                        disabled={busy}
                        onChange={e =>
                            setKeep(
                                e.target.checked === info.keepAlive ? undefined : e.target.checked,
                            )
                        }
                    />
                    长期保活
                </label>
                <label>
                    保活间隔（30–86400 秒，默认 180 秒）
                    <input
                        {...intervalInput}
                        required
                        disabled={busy}
                        value={interval ?? info.interval}
                        onChange={e =>
                            setSeconds(
                                e.target.value === String(info.interval)
                                    ? undefined
                                    : e.target.value,
                            )
                        }
                    />
                </label>
                <label>
                    <input
                        type="checkbox"
                        checked={reconnect ?? info.autoReconnect}
                        disabled={busy}
                        onChange={e =>
                            setReconnect(
                                e.target.checked === info.autoReconnect
                                    ? undefined
                                    : e.target.checked,
                            )
                        }
                    />
                    自动重连
                </label>
                <div className="actions">
                    <button disabled={!canSave}>保存保活设置</button>
                    <button
                        type="button"
                        disabled={busy || d.state !== "device"}
                        onClick={async () => {
                            setStatus("pinging");
                            await submit({ op: "ping", device: d.id });
                            setStatus(undefined);
                        }}
                    >
                        {status === "pinging" ? "正在检测…" : "立即检测"}
                    </button>
                    {status === "saved" && <small role="status">已保存</small>}
                </div>
            </form>
        </section>
    );
}

function SwitchChange({
    label,
    value,
    change,
    disabled,
}: {
    label: string;
    value?: boolean;
    change: (value?: boolean) => void;
    disabled: boolean;
}) {
    return (
        <label>
            {label}
            <select
                disabled={disabled}
                value={value?.toString() ?? ""}
                onChange={e =>
                    change(e.target.value === "" ? undefined : e.target.value === "true")
                }
            >
                <option value="">不修改</option>
                <option value="true">开启</option>
                <option value="false">关闭</option>
            </select>
        </label>
    );
}

type BatchProps = {
    remotes: DeviceView[];
    selected: DeviceView[];
    select: (ids?: Set<string>) => void;
    submit: Submit;
};
export function BatchKeepAlive({ remotes, selected, select, submit }: BatchProps) {
    const [keep, setKeep] = useState<boolean>();
    const [interval, setSeconds] = useState("");
    const [reconnect, setReconnect] = useState<boolean>();
    const [busy, setBusy] = useState(false);
    const policy: Partial<ConnectionPolicy> = {};
    const changes: string[] = [];
    if (keep !== undefined) {
        policy.keepAlive = keep;
        changes.push(keep ? "开启长期保活" : "关闭长期保活");
    }
    if (interval !== "") {
        policy.interval = Number(interval);
        changes.push(`保活间隔 ${policy.interval} 秒`);
    }
    if (reconnect !== undefined) {
        policy.autoReconnect = reconnect;
        changes.push(reconnect ? "开启自动重连" : "关闭自动重连");
    }
    const canApply =
        !busy &&
        selected.length > 0 &&
        changes.length > 0 &&
        (policy.interval === undefined || validInterval(policy.interval));
    return (
        <form
            className="access"
            onSubmit={async e => {
                e.preventDefault();
                if (!canApply) return;
                const addresses = selected.map(d => d.serial).join("、");
                if (
                    !confirm(
                        `对选中的 ${selected.length} 台远程设备应用以下设置？\n${changes.join("，")}，其他设置不变。\n${addresses}`,
                    )
                )
                    return;
                setBusy(true);
                const saved = await submit({
                    op: "connection",
                    devices: selected.map(d => d.id),
                    policy,
                });
                setBusy(false);
                if (saved) select();
            }}
        >
            <div className="actions">
                <strong>
                    批量保活 · 已选 {selected.length} / {remotes.length} 台远程设备
                </strong>
                <button
                    type="button"
                    disabled={busy || !remotes.length}
                    onClick={() => select(new Set(remotes.map(d => d.id)))}
                >
                    全选当前筛选
                </button>
                <button
                    type="button"
                    disabled={busy || !selected.length}
                    onClick={() => select(new Set())}
                >
                    清空选择
                </button>
            </div>
            <div className="toolGrid">
                <SwitchChange label="长期保活" value={keep} change={setKeep} disabled={busy} />
                <label>
                    保活间隔（30–86400 秒）
                    <input
                        {...intervalInput}
                        placeholder="留空不修改"
                        disabled={busy}
                        value={interval}
                        onChange={e => setSeconds(e.target.value)}
                    />
                </label>
                <SwitchChange
                    label="自动重连"
                    value={reconnect}
                    change={setReconnect}
                    disabled={busy}
                />
            </div>
            <div className="actions">
                <button className="primary" disabled={!canApply}>
                    应用到已选设备
                </button>
                <button type="button" disabled={busy} onClick={() => select()}>
                    取消
                </button>
            </div>
        </form>
    );
}
