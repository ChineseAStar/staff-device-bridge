import { randomUUID } from "node:crypto";
import type { DeviceView, ScreenState } from "../shared/admin.js";
import type { Sessions } from "./session.js";
import type { Devices } from "./devices.js";
import { runShell, type ShellDispatch } from "../shared/shell.js";

// Read only screen-related fields. Never send a window dump to the browser.
const timeoutKey = "system screen_off_timeout";
const sampleCommand = `dumpsys power | grep -E 'mWakefulness=|mStayOn=|mIsPowered=' | head -6
 dumpsys window policy | grep -E '(^|[[:space:]])showing=' | head -6
 printf '\\ntimeout='; settings --user current get ${timeoutKey} 2>/dev/null || :`;
function parseTimeout(text: string) {
    if (text === "null") return null;
    const value = Number(text);
    if (/^-?\d{1,10}$/.test(text) && value >= -2147483648 && value <= 2147483647) return value;
}
const setting = "global stay_on_while_plugged_in";
const charging = 7; // AC, USB and wireless. Preserve other power-source bits.

export interface WebAccess {
    signal: AbortSignal;
    valid(): boolean;
}
type Target = { id: string; hardware: string; signal: AbortSignal; access: WebAccess } & (
    | { usb: NonNullable<ReturnType<Sessions["usbWeb"]>>; transport?: never }
    | { usb?: never; transport: number }
);
type Sample = { signal: AbortSignal; time: number; state?: ScreenState };
export class Screens {
    private samples = new Map<string, Sample>();
    private sampling = 0;
    // Only this instance owns the web connections. Revisions need not survive
    // restart, but must change even when the new backup has identical values.
    private readonly stayBackups = new Map<string, string>();
    private readonly timeoutBackups = new Map<string, string>();
    constructor(
        private devices: Devices,
        private sessions: Sessions,
    ) {}

    private revision(backups: Map<string, string>, hardware: string) {
        let revision = backups.get(hardware);
        if (!revision) {
            revision = randomUUID();
            backups.set(hardware, revision);
        }
        return revision;
    }
    target(
        id: string,
        generation: string | undefined,
        access: WebAccess,
        hostWeb?: string,
    ): Target {
        const d = this.devices.entries.get(id);
        // A submitted USB form must never migrate to a new mount or host ADB.
        if (generation !== undefined) {
            const usb = this.sessions.usbWeb(id);
            if (
                hostWeb !== undefined ||
                !usb ||
                !d?.hardware ||
                usb.route.generation !== generation
            )
                throw Error("USB 操作通道已变化，请刷新后重试");
            return { id, hardware: d.hardware, usb, signal: usb.route.signal, access };
        }
        if (this.sessions.usbBusy(id)) throw Error("USB 交接中或客户端网页操作尚不可用");
        if (
            !d?.hardware ||
            d.state !== "device" ||
            !d.transport ||
            !d.inspection ||
            d.inspection.signal.aborted
        )
            throw Error("请选择已核验身份的在线 Android 设备");
        const session = this.devices.webSession(id);
        if (!hostWeb || session.generation !== hostWeb || session.signal.aborted)
            throw Error("ADB 操作通道已变化，请刷新后重试");
        return {
            id,
            hardware: d.hardware,
            transport: d.transport,
            signal: session.signal,
            access,
        };
    }
    async shell(t: Target, command: string, signal = t.signal, dispatch?: ShellDispatch) {
        const { valid } = t.access;
        if (!valid()) throw Error("管理会话已结束");
        signal = AbortSignal.any([signal, t.access.signal]);
        signal.throwIfAborted();
        const result = t.usb
            ? await t.usb.channel.shell(t.usb.route, command, signal, valid, dispatch)
            : await runShell(this.devices.port, t.transport, command, signal, valid, dispatch);
        signal.throwIfAborted();
        return result;
    }
    private async exec(t: Target, command: string, signal: AbortSignal) {
        const result = await this.shell(t, command, signal);
        if (result.exit !== 0) throw Error("手机未接受操作，请检查 USB 调试及输入控制权限");
        return result.output.trim();
    }
    private async read(t: Target, signal: AbortSignal) {
        const text = await this.exec(t, sampleCommand, signal);
        const flag = (name: string) => {
            const value = text.match(new RegExp(`(?:^|\\s)${name}=(true|false)\\b`))?.[1];
            return value === undefined ? undefined : value === "true";
        };
        const wake = text.match(/\bmWakefulness=(Awake|Asleep|Dozing|Dreaming)\b/)?.[1];
        return {
            awake: wake ? wake === "Awake" : undefined,
            locked: flag("showing"),
            powered: flag("mIsPowered"),
            timeoutMs: parseTimeout(text.match(/^timeout=(\S+)$/m)?.[1] ?? ""),
            staying: flag("mStayOn"),
        };
    }
    // Only sample while an authenticated dashboard is visible, not as an ADB heartbeat.
    view(
        d: Pick<DeviceView, "id" | "state">,
        active?: WebAccess,
        generation?: string,
        hostWeb?: string,
    ) {
        if (!generation && d.state !== "device") return;
        const hardware = this.devices.entries.get(d.id)?.hardware;
        if (!hardware) return;
        let sample = this.samples.get(hardware);
        if (sample?.signal.aborted) sample = undefined;
        if (active && this.sampling < 4 && (!sample || Date.now() - sample.time > 12000)) {
            const t = this.target(d.id, generation, active, hostWeb);
            if (!t.usb || t.usb.channel.canSample) this.sample(t, sample);
        }
        const profile = this.devices.profiles.get(hardware);
        return {
            ...sample?.state,
            managed: profile?.stayOriginal !== undefined,
            stayBackup:
                profile?.stayOriginal !== undefined
                    ? this.revision(this.stayBackups, hardware)
                    : undefined,
            timeoutManaged: !!profile?.timeout,
            timeoutBackup: profile?.timeout
                ? this.revision(this.timeoutBackups, hardware)
                : undefined,
        };
    }
    private sample(t: Target, sample?: Sample) {
        const next: Sample = { signal: t.signal, time: Date.now(), state: sample?.state };
        this.samples.set(t.hardware, next);
        this.sampling++;
        void this.read(t, AbortSignal.any([t.signal, AbortSignal.timeout(4000)]))
            .then(
                state => (next.state = state),
                () => (next.state = undefined),
            )
            .finally(() => this.sampling--);
    }
    // Check again on Android, not across a second round trip. The settings CLI
    // has no atomic compare-and-set; a simultaneous local writer can still race.
    private async change(
        t: Target,
        settings: string,
        key: string,
        current: number | null,
        desired: number | null,
        signal: AbortSignal,
        undoPreparation: () => void,
    ) {
        const write = desired === null ? `delete ${key}` : `put ${key} ${desired}`;
        const command = `value=$(${settings} get ${key}) || exit 1; [ "$value" = "${current}" ] || exit 42; ${settings} ${write} || exit 1`;
        const dispatch = { sent: false };
        const result = await this.shell(t, command, signal, dispatch).catch(error => {
            // An invitation or host transport selection is not a settings write.
            // After dispatch, a disconnect cannot tell us whether Android wrote it.
            if (!dispatch.sent) undoPreparation();
            throw error;
        });
        // Only our comparison can produce 42. Keep the backup for all other failures.
        if (result.exit === 42) {
            undoPreparation();
            throw Error("手机的屏幕设置已在其他位置变更，未覆盖");
        }
        if (result.exit !== 0) throw Error("手机未接受操作，请检查 USB 调试及输入控制权限");
    }
    async timeout(t: Target, ms: number | null, signal: AbortSignal, backup?: string) {
        const profiles = this.devices.profiles;
        const saved = profiles.get(t.hardware)?.timeout;
        if (ms === null && (!saved || !backup || this.timeoutBackups.get(t.hardware) !== backup))
            throw Error("休眠备份已变化，请刷新后重新确认");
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
            if (ms !== null) {
                this.timeoutBackups.delete(t.hardware);
                profiles.timeout(t.hardware, {
                    user,
                    original,
                    value: ms,
                    previous: previous ?? undefined,
                });
            }
            try {
                await this.change(t, settings, timeoutKey, current, desired, signal, () => {
                    if (ms !== null) profiles.timeout(t.hardware, saved);
                });
                if ((await read()) !== desired)
                    throw Error("手机未应用自动休眠设置，请检查系统限制");
            } finally {
                if (ms !== null) this.timeoutBackups.delete(t.hardware);
                this.samples.delete(t.hardware);
            }
        }
        if (saved && desired === original) {
            profiles.timeout(t.hardware, undefined);
            this.timeoutBackups.delete(t.hardware);
        } else if (ms !== null && (previous !== null || saved?.previous !== undefined)) {
            profiles.timeout(t.hardware, { user, original, value: ms });
            this.timeoutBackups.delete(t.hardware);
        }
    }
    async stay(t: Target, enabled: boolean, signal: AbortSignal, backup?: string) {
        const profiles = this.devices.profiles;
        const read = async () => {
            const value = await this.exec(t, `settings get ${setting}`, signal);
            if (value === "null") return null;
            if (!/^\d{1,9}$/.test(value)) throw Error("无法读取手机的充电常亮设置");
            return Number(value);
        };
        const original = profiles.get(t.hardware)?.stayOriginal;
        if (
            !enabled &&
            (original === undefined || !backup || this.stayBackups.get(t.hardware) !== backup)
        )
            throw Error("常亮备份已变化，请刷新后重新确认");
        const current = await read();
        const before = original === undefined ? current : original;
        const managed = (before ?? 0) | charging;
        if (current !== before && current !== managed)
            throw Error("手机的常亮设置已在其他位置变更，未覆盖");
        // Persist the exact old value before changing Android. A failed write can be retried or restored.
        if (enabled && original === undefined) profiles.stay(t.hardware, current);
        const desired = enabled ? managed : before;
        if (current !== desired) {
            try {
                await this.change(t, "settings", setting, current, desired, signal, () => {
                    if (original === undefined) profiles.stay(t.hardware, undefined);
                });
                if ((await read()) !== desired)
                    throw Error("手机未应用充电常亮设置，请检查系统限制");
            } finally {
                if (original === undefined) this.stayBackups.delete(t.hardware);
                this.samples.delete(t.hardware);
            }
        }
        if (!enabled) {
            profiles.stay(t.hardware, undefined);
            this.stayBackups.delete(t.hardware);
        }
        this.samples.delete(t.hardware);
        if (enabled) await this.exec(t, "input keyevent KEYCODE_WAKEUP", signal);
    }
}
