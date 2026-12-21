import { setTimeout as delay } from "node:timers/promises";
import type { DeviceView, ScreenState } from "../shared/admin.js";
import type { Devices } from "./devices.js";
import { runShell } from "./shell.js";

// Read only screen-related fields. Never send a window dump to the browser.
const statusCommand = `dumpsys power | grep -E 'mWakefulness=|mStayOn=|mIsPowered=' | head -6
 dumpsys window policy | grep -E '(^|[[:space:]])(showing|secure)=' | head -6`;
const timeoutKey = "system screen_off_timeout";
const sampleCommand = `${statusCommand}
 printf '\\ntimeout='; settings --user current get ${timeoutKey} 2>/dev/null || :`;
function parseTimeout(text: string) {
    if (text === "null") return null;
    const value = Number(text);
    if (/^-?\d{1,10}$/.test(text) && value >= -2147483648 && value <= 2147483647) return value;
}
const setting = "global stay_on_while_plugged_in";
const charging = 7; // AC, USB and wireless. Preserve other power-source bits.

type Target = { id: string; hardware: string; transport: number; signal: AbortSignal };
type Sample = { signal: AbortSignal; time: number; state?: ScreenState };
export class Screens {
    private samples = new Map<string, Sample>();
    private sampling = 0;
    constructor(private devices: Devices) {}

    target(id: string): Target {
        const d = this.devices.entries.get(id);
        if (
            !d?.hardware ||
            d.state !== "device" ||
            !d.transport ||
            !d.inspection ||
            d.inspection.signal.aborted
        )
            throw Error("请选择已核验身份的在线 Android 设备");
        return { id, hardware: d.hardware, transport: d.transport, signal: d.inspection.signal };
    }
    private async exec(t: Target, command: string, signal: AbortSignal) {
        signal.throwIfAborted();
        const result = await runShell(this.devices.port, t.transport, command, signal);
        signal.throwIfAborted();
        if (result.exit !== 0) throw Error("手机未接受操作，请检查 USB 调试及输入控制权限");
        return result.output.trim();
    }
    private async read(t: Target, signal: AbortSignal, command = statusCommand) {
        const text = await this.exec(t, command, signal);
        const flag = (name: string) => {
            const value = text.match(new RegExp(`(?:^|\\s)${name}=(true|false)\\b`))?.[1];
            return value === undefined ? undefined : value === "true";
        };
        const wake = text.match(/\bmWakefulness=(Awake|Asleep|Dozing|Dreaming)\b/)?.[1];
        return {
            awake: wake ? wake === "Awake" : undefined,
            locked: flag("showing"),
            secure: flag("secure"),
            powered: flag("mIsPowered"),
            timeoutMs: parseTimeout(text.match(/^timeout=(\S+)$/m)?.[1] ?? ""),
            staying: flag("mStayOn"),
        };
    }
    // Only sample while an authenticated dashboard is visible, not as an ADB heartbeat.
    view(d: Pick<DeviceView, "id" | "state">, active: boolean) {
        if (d.state !== "device") return;
        const t = this.target(d.id);
        let sample = this.samples.get(t.hardware);
        if (sample?.signal.aborted) sample = undefined;
        if (active && this.sampling < 4 && (!sample || Date.now() - sample.time > 12000)) {
            const next: Sample = { signal: t.signal, time: Date.now(), state: sample?.state };
            this.samples.set(t.hardware, next);
            this.sampling++;
            void this.read(t, AbortSignal.any([t.signal, AbortSignal.timeout(4000)]), sampleCommand)
                .then(
                    state => (next.state = state),
                    () => (next.state = undefined),
                )
                .finally(() => this.sampling--);
        }
        const profile = this.devices.profiles.get(t.hardware);
        return {
            ...sample?.state,
            managed: profile?.stayOriginal !== undefined,
            timeoutManaged: !!profile?.timeout,
        };
    }
    async input(t: Target, action: "wake" | "swipe" | "control", signal: AbortSignal) {
        this.samples.delete(t.hardware);
        try {
            await this.exec(t, "input keyevent KEYCODE_WAKEUP", signal);
            if (action === "wake") return;
            await delay(400, undefined, { signal });
            const state = await this.read(t, signal);
            // Automatic swiping is for a positively identified non-secure lock screen only.
            if (action === "control" && !(state.locked && state.secure === false && state.awake))
                return;
            if (state.locked === false) return;
            const size = await this.exec(t, "wm size", signal);
            const match = [...size.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g)].at(-1);
            if (!match) throw Error("无法获取屏幕尺寸");
            const x = Math.floor(Number(match[1]) / 2),
                h = Number(match[2]);
            await this.exec(
                t,
                `input swipe ${x} ${Math.floor(h * 0.78)} ${x} ${Math.floor(h * 0.22)} 320`,
                signal,
            );
        } finally {
            this.samples.delete(t.hardware);
        }
    }
    async timeout(t: Target, ms: number | null, signal: AbortSignal) {
        const profiles = this.devices.profiles;
        const saved = profiles.get(t.hardware)?.timeout;
        if (ms === null && !saved) throw Error("没有可恢复的休眠设置");
        // Pin every command to the same Android user, even if the foreground user changes.
        const id = await this.exec(t, "am get-current-user", signal);
        if (!/^\d{1,9}$/.test(id)) throw Error("无法确认 Android 当前用户");
        const user = Number(id);
        if (saved && saved.user !== user)
            throw Error(`请先切回 Android 用户 ${saved.user} 并恢复原休眠设置`);
        const settings = `settings --user ${user}`;
        const read = async () => {
            const value = parseTimeout(await this.exec(t, `${settings} get ${timeoutKey}`, signal));
            if (value === undefined) throw Error("无法读取手机的自动休眠设置");
            return value;
        };
        const current = await read();
        const original = saved ? saved.original : current;
        if (saved && current !== saved.value && current !== saved.previous && current !== original)
            throw Error("手机的休眠设置已在其他位置变更，未覆盖");
        const desired = ms === null ? original : ms;
        const previous = current !== original && current !== desired ? current : null;
        if (current !== desired) {
            // Between two managed values a disconnect can leave either one on the device.
            // Persist both until readback; never replace the very first backup.
            if (ms !== null)
                profiles.timeout(t.hardware, {
                    user,
                    original,
                    value: ms,
                    previous: previous ?? undefined,
                });
            try {
                await this.exec(
                    t,
                    desired === null
                        ? `${settings} delete ${timeoutKey}`
                        : `${settings} put ${timeoutKey} ${desired}`,
                    signal,
                );
                if ((await read()) !== desired)
                    throw Error("手机未应用自动休眠设置，请检查系统限制");
            } finally {
                this.samples.delete(t.hardware);
            }
        }
        if (saved && desired === original) profiles.timeout(t.hardware, undefined);
        else if (ms !== null && (previous !== null || saved?.previous !== undefined))
            profiles.timeout(t.hardware, { user, original, value: ms });
    }
    async stay(t: Target, enabled: boolean, signal: AbortSignal) {
        const profiles = this.devices.profiles;
        const read = async () => {
            const value = await this.exec(t, `settings get ${setting}`, signal);
            if (value === "null") return null;
            if (!/^\d{1,9}$/.test(value)) throw Error("无法读取手机的充电常亮设置");
            return Number(value);
        };
        const current = await read();
        const original = profiles.get(t.hardware)?.stayOriginal;
        if (!enabled && original === undefined) return;
        const before = original === undefined ? current : original;
        const managed = (before ?? 0) | charging;
        if (current !== before && current !== managed)
            throw Error("手机的常亮设置已在其他位置变更，未覆盖");
        // Persist the exact old value before changing Android. A failed write can be retried or restored.
        if (enabled && original === undefined) profiles.stay(t.hardware, current);
        const desired = enabled ? managed : before;
        if (current !== desired) {
            await this.exec(
                t,
                desired === null
                    ? `settings delete ${setting}`
                    : `settings put ${setting} ${desired}`,
                signal,
            );
            if ((await read()) !== desired) throw Error("手机未应用充电常亮设置，请检查系统限制");
        }
        if (!enabled) profiles.stay(t.hardware, undefined);
        this.samples.delete(t.hardware);
        if (enabled) await this.input(t, "wake", signal);
    }
}
