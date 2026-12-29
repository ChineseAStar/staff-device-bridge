import { spawn } from "node:child_process";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { heartbeat } from "../shared/adb-checks.js";

// One independent cookie and one anonymous control pipe per export. Never
// multiplex the guard handshake with USB payloads, stderr or tracker events.
export function inhibitAutomount(control: Duplex, lost: () => void) {
    const file = fileURLToPath(new URL("./assets/gnome-guard.py", import.meta.url));
    const child = spawn("/usr/bin/python3", ["-IBu", file], { stdio: ["pipe", "pipe", "ignore"] });
    let ended = false;
    let deadline: NodeJS.Timeout | undefined;
    let checking: { signal: AbortSignal } | undefined;
    let confirmed = false;
    function finish() {
        clearTimeout(deadline);
        if (ended) return;
        ended = true;
        control.unpipe(child.stdin);
        child.stdout.unpipe(control);
        child.stdin.end("!");
        control.destroy();
    }
    function failed() {
        if (ended) return;
        finish();
        lost();
    }
    child.once("error", failed);
    child.once("close", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    // Losing the exporter's control pipe is NOT evidence of host return.
    control.on("error", () => control.destroy());
    control.pipe(child.stdin, { end: false });
    child.stdout.pipe(control, { end: false });
    return {
        finish,
        reset() {
            checking = undefined;
        },
        returning() {
            if (ended) return;
            // Bound desktop impact even if the phone is unplugged forever.
            // Expiry never clears a marker or certifies a successful return.
            deadline = setTimeout(() => {
                if (ended) return;
                console.warn("USB 归还长时间未确认，结束本次桌面保护，保留归还记录");
                finish();
            }, 90000).unref();
        },
        stable(port: number, transport: number, signal: AbortSignal, changed: () => void) {
            if (checking?.signal === signal) return confirmed;
            const round = { signal };
            checking = round;
            confirmed = false;
            setTimeout(async () => {
                if (signal.aborted || checking !== round) return;
                const ok = await heartbeat(port, transport, signal).catch(() => false);
                if (signal.aborted || checking !== round) return;
                if (ok) confirmed = true;
                else checking = undefined;
                changed();
            }, 5000).unref();
            return false;
        },
    };
}
