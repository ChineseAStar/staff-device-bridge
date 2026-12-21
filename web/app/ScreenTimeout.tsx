import { useState } from "react";
import type { ScreenChange } from "../../shared/admin";

export function duration(ms: number | null) {
    if (ms === null) return "系统默认";
    if (ms <= 0) return `${ms} ms`;
    if (ms % 3600000 === 0) return `${ms / 3600000} 小时`;
    if (ms % 60000 === 0) return `${ms / 60000} 分钟`;
    return `${ms / 1000} 秒`;
}

export function describe(change: ScreenChange) {
    if (change.action === "timeout")
        return change.timeoutMs === null
            ? "恢复原休眠设置"
            : `无操作 ${duration(change.timeoutMs)} 后自动休眠`;
    return change.action === "stay" ? "启用充电常亮并立即唤醒，可能增加耗电" : "恢复原常亮设置";
}

export function ScreenTimeout({
    busy,
    managed,
    apply,
}: {
    busy: boolean;
    managed: boolean;
    apply: (change: ScreenChange) => void;
}) {
    const [preset, choose] = useState("1800");
    const [custom, edit] = useState("");
    const seconds = Number(preset || custom);
    const valid = Number.isInteger(seconds) && seconds >= 15 && seconds <= 86400;
    return (
        <section className="access">
            <label>
                自动休眠时间
                <select disabled={busy} value={preset} onChange={e => choose(e.target.value)}>
                    {[15, 30, 60, 120, 300, 600, 1800, 3600, 7200, 28800, 86400].map(value => (
                        <option key={value} value={value}>
                            {duration(value * 1000)}
                        </option>
                    ))}
                    <option value="">自定义</option>
                </select>
            </label>
            {!preset && (
                <label>
                    时长（15–86400 秒）
                    <input
                        type="number"
                        min={15}
                        max={86400}
                        step={1}
                        disabled={busy}
                        value={custom}
                        onChange={e => edit(e.target.value)}
                    />
                </label>
            )}
            <small>
                修改当前 Android
                用户的系统设置，不会唤醒手机。系统策略可能缩短亮屏时间；接电时需要持续亮屏请用「充电常亮」。
            </small>
            <div className="actions">
                <button
                    disabled={busy || !valid}
                    onClick={() => apply({ action: "timeout", timeoutMs: seconds * 1000 })}
                >
                    设置休眠时间
                </button>
                {managed && (
                    <button
                        disabled={busy}
                        onClick={() => apply({ action: "timeout", timeoutMs: null })}
                    >
                        恢复原休眠设置
                    </button>
                )}
            </div>
        </section>
    );
}
