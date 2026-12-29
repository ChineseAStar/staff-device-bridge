import { createConnection } from "node:net";
import type { Check, Readiness, Report } from "./checks.js";

// Use the existing server only. Never open a service before it accepts this transport.
async function request(port: number, transport: number, signal: AbortSignal, service: string) {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(transport) || transport <= 0) return;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    const socket = createConnection({
        host: "127.0.0.1",
        port,
        signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
    });
    const send = (text: string) =>
        socket.write(Buffer.byteLength(text).toString(16).padStart(4, "0") + text);
    const chunks = socket[Symbol.asyncIterator]();
    async function read(min: number) {
        let data = Buffer.alloc(0);
        while (data.length < min) {
            const { value, done } = await chunks.next();
            if (done) break;
            if (data.length + value.length > 1024) throw Error("ADB response too large");
            data = Buffer.concat([data, value]);
        }
        return data;
    }
    try {
        send(`host:transport-id:${transport}`);
        if ((await read(4)).toString() !== "OKAY") return;
        signal.throwIfAborted();
        send(service);
        if (service !== "sync:") {
            const response = (await read(Infinity)).toString();
            if (response.startsWith("OKAY") && response.endsWith("\n"))
                return response.slice(4, -1);
            return;
        }
        if ((await read(4)).toString() !== "OKAY") return;
        // Sync v1 STAT returns mode, size and mtime, never file contents.
        const stat = Buffer.from("STAT\0\0\0\0/system/bin/sh");
        stat.writeUInt32LE(stat.length - 8, 4);
        socket.write(stat);
        const reply = await read(16);
        if (reply.length === 16 && reply.toString("utf8", 0, 4) === "STAT" && reply.readUInt32LE(4))
            return "ok";
    } catch {
        signal.throwIfAborted();
    } finally {
        socket.destroy();
    }
}

// An exact response on an already selected transport; never fall back to -s.
export function usbSerial(port: number, transport: number, signal: AbortSignal) {
    return request(port, transport, signal, "exec:getprop ro.serialno");
}

// Separate short-lived service on the pinned transport, never an existing interactive shell.
export async function heartbeat(port: number, transport: number, signal: AbortSignal) {
    return (await request(port, transport, signal, "exec:echo ok")) === "ok";
}

// Keep the kernel boot UUID optional, even when Android isn't ready yet.
const bootUuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;

// A routine probe stops at the first unmet prerequisite.
async function inspect(port: number, transport: number, signal: AbortSignal, full: boolean) {
    const failed = full ? "echo no" : "exit";
    const script = `exec:exec 2>/dev/null
echo shell
IFS= read -r id < /proc/sys/kernel/random/boot_id && printf 'boot_id:%s\\n' "$id"
boot=$(getprop sys.boot_completed) && [ "$boot" = 1 ] && echo boot || ${failed}
path=$(pm path android) || path=
case "$path" in package:/?*.apk) echo package;; *) ${failed};; esac
# Android 7 lacks the activity shell queries. Filter its user state on the phone.
case "$(getprop ro.build.version.sdk)" in
    24|25)
        user=$(am get-current-user) || exit
        case "$user" in ''|*[!0-9]*) exit;; esac
        state=$(dumpsys activity processes | sed -n "s/^ *User #$user: state=//p") || exit
        current=$(am get-current-user) || exit
        ;;
    *)
        user=$(cmd activity get-current-user) || exit
        case "$user" in ''|*[!0-9]*) exit;; esac
        state=$(cmd activity get-started-user-state "$user") || exit
        current=$(cmd activity get-current-user) || exit
        ;;
esac
[ "$current" = "$user" ] || exit
case "$state" in RUNNING_UNLOCKED|RUNNING_LOCKED) echo "$state";; esac`;
    const result = await request(port, transport, signal, script);
    const lines = result?.split("\n") ?? [];
    if (lines.shift() !== "shell") return { shell: false };
    const id = lines[0]?.startsWith("boot_id:") ? lines.shift()?.slice(8) : undefined;
    const bootId = id && bootUuid.test(id) ? id.toLowerCase() : undefined;
    const [boot, pm, state, extra] = lines;
    let unlocked: boolean | undefined;
    if (extra === undefined && (state === "RUNNING_UNLOCKED" || state === "RUNNING_LOCKED"))
        unlocked = state === "RUNNING_UNLOCKED";
    return { shell: true, boot: boot === "boot", pm: pm === "package", unlocked, bootId };
}

export async function probe(port: number, transport: number, signal: AbortSignal) {
    const { shell, boot, pm, unlocked, bootId } = await inspect(port, transport, signal, false);
    signal.throwIfAborted();
    let readiness: Readiness;
    if (!shell) readiness = "waiting";
    else if (!boot) readiness = "booting";
    else if (!pm) readiness = "package";
    else if (unlocked === undefined) readiness = "unconfirmed";
    else readiness = unlocked ? "ready" : "locked";
    return { readiness, bootId };
}

function check(name: string, passed: boolean | undefined, yes: string, no: string): Check {
    if (passed === undefined) return { name, state: "unknown", detail: "未能确认" };
    return { name, state: passed ? "pass" : "fail", detail: passed ? yes : no };
}

export async function selfCheck(
    port: number,
    transport: number,
    signal: AbortSignal,
): Promise<Report> {
    const [{ shell, boot, pm, unlocked }, sync, log] = await Promise.all([
        inspect(port, transport, signal, true),
        request(port, transport, signal, "sync:"),
        request(
            port,
            transport,
            signal,
            'exec:info=$(logcat -g 2>/dev/null) && [ -n "$info" ] && echo ok',
        ),
    ]);
    signal.throwIfAborted();
    return {
        time: Date.now(),
        checks: [
            check("Shell", shell, "响应正常", "无响应或连接中断"),
            check("系统启动", boot, "启动完成", "启动未完成"),
            check("包管理器", pm, "可查询系统包", "无法查询系统包"),
            check("当前用户", unlocked, "已完成首次解锁", "等待首次解锁"),
            check("文件同步", sync === "ok", "可查询系统文件属性", "无法查询系统文件属性"),
            check("Logcat", log === "ok", "可查询日志缓冲区大小", "无法查询日志缓冲区大小"),
        ],
    };
}
