import { useState } from "react";
import type { Action, DeviceView, ScreenChange } from "../../shared/admin";
import { describe, duration, ScreenTimeout } from "./ScreenTimeout";

export function BatchScreen({
    list,
    submit,
}: {
    list: DeviceView[];
    submit: (action: Action) => Promise<boolean>;
}) {
    const [ids, select] = useState<string[]>();
    const [report, status] = useState("");
    const [busy, run] = useState(false);
    const online = list.filter(d => d.state === "device");
    const targets = online.filter(d => ids?.includes(d.id));
    if (ids && !busy && targets.length !== ids.length) select(targets.map(d => d.id));
    async function apply(change: ScreenChange) {
        const changes = targets.filter(d => {
            if (change.action === "restore") return d.screen?.managed;
            if (change.action === "timeout" && change.timeoutMs === null)
                return d.screen?.timeoutManaged;
            return true;
        });
        if (!changes.length) return status("没有可恢复的设备");
        if (
            !confirm(
                `${describe(change)} · ${changes.length} 台。会修改手机系统设置，并断开相应的远程通道。是否继续？`,
            )
        )
            return;
        run(true);
        const failed: string[] = [];
        for (const d of changes) {
            if (!(await submit({ op: "screen", device: d.id, owner: d.occupant, ...change })))
                failed.push(d.alias || d.model || d.id.slice(0, 8));
        }
        status(
            `已完成 ${changes.length - failed.length}/${changes.length}` +
                (failed.length ? `，未完成：${failed.join("、")}` : ""),
        );
        run(false);
    }
    if (!ids)
        return online.length > 1 ? (
            <button
                onClick={() => {
                    select([]);
                    status("");
                }}
            >
                批量设置屏幕
            </button>
        ) : null;
    return (
        <article>
            <strong>批量设置屏幕 · 仅选同一手机的一个入口</strong>
            {online.map(d => (
                <label key={d.id}>
                    <input
                        type="checkbox"
                        disabled={busy || d.controlled}
                        checked={ids.includes(d.id)}
                        onChange={e =>
                            select(
                                e.target.checked ? [...ids, d.id] : ids.filter(id => id !== d.id),
                            )
                        }
                    />
                    {d.alias || d.model} · {d.serial}
                    {d.screen?.managed ? " · 已设常亮" : ""}
                    {d.screen?.timeoutMs !== undefined &&
                        ` · 休眠：${duration(d.screen.timeoutMs)}`}
                    {d.screen?.timeoutManaged && " · 已备份休眠设置"}
                </label>
            ))}
            <div className="actions">
                <button
                    disabled={busy || !targets.length}
                    onClick={() => apply({ action: "stay" })}
                >
                    启用充电常亮
                </button>
                <button
                    disabled={busy || !targets.length}
                    onClick={() => apply({ action: "restore" })}
                >
                    恢复原常亮设置
                </button>
            </div>
            <ScreenTimeout
                busy={busy || !targets.length}
                managed={targets.some(d => d.screen?.timeoutManaged)}
                apply={apply}
            />
            <div className="actions">
                <button disabled={busy} onClick={() => select(undefined)}>
                    完成
                </button>
            </div>
            <small role="status">{busy ? "正在应用…" : report}</small>
        </article>
    );
}
