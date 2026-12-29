import { useState } from "react";
import type { Action, DeviceView, ScreenChange } from "../../shared/admin";
import { webTarget } from "./Device";
import { describe, duration, ScreenTimeout } from "./ScreenTimeout";

export function BatchScreen({
    list,
    submit,
}: {
    list: DeviceView[];
    submit: (action: Action) => Promise<boolean>;
}) {
    const [keys, select] = useState<string[]>();
    const [report, status] = useState("");
    const [busy, run] = useState(false);
    // Bind both the selection and confirmed changes to the exact transport generation.
    const online = list.flatMap(d => {
        const route = webTarget(d);
        if (!route) return [];
        const target = { ...route, batch: d.screen?.batch };
        return [{ d, target, key: JSON.stringify(target) }];
    });
    const targets = online.filter(
        ({ d, key }) => !!d.screen?.batch && !d.controlled && keys?.includes(key),
    );
    // The host and TCP entries of one phone have different routes but share
    // one hardware batch revision. Never silently switch the selected route.
    const selected = new Set(targets.map(({ target }) => target.batch));
    if (keys && targets.length !== keys.length) select(targets.map(t => t.key));
    async function apply(change: ScreenChange) {
        const changes = targets.filter(({ d }) => {
            if (change.action === "restore") return d.screen?.managed;
            if (change.action === "timeout" && change.timeoutMs === null)
                return d.screen?.timeoutManaged;
            return true;
        });
        if (!changes.length) return status("没有可恢复的设备");
        if (!confirm(`${describe(change)} · ${changes.length} 台。将修改手机系统设置，是否继续？`))
            return;
        run(true);
        const failed: string[] = [];
        for (const { d, target } of changes) {
            const backup =
                change.action === "restore"
                    ? d.screen?.stayBackup
                    : change.action === "timeout" && change.timeoutMs === null
                      ? d.screen?.timeoutBackup
                      : undefined;
            if (!(await submit({ op: "screen", ...target, ...change, backup })))
                failed.push(d.alias || d.model || d.id.slice(0, 8));
        }
        status(
            `已完成 ${changes.length - failed.length}/${changes.length}` +
                (failed.length ? `，未完成：${failed.join("、")}` : ""),
        );
        run(false);
    }
    if (!keys)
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
            {online.map(({ d, target, key }) => (
                <label key={key}>
                    <input
                        type="checkbox"
                        disabled={
                            busy ||
                            d.controlled ||
                            !target.batch ||
                            (selected.has(target.batch) && !keys.includes(key))
                        }
                        checked={keys.includes(key)}
                        onChange={e =>
                            select(e.target.checked ? [...keys, key] : keys.filter(k => k !== key))
                        }
                    />
                    {d.alias || d.model} · {d.serial}
                    {target.usbWeb && " · USB 独占"}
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
                managed={targets.some(({ d }) => d.screen?.timeoutManaged)}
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
