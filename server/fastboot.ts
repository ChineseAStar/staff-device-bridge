import { execFile } from "node:child_process";
import type { Socket } from "node:net";
import { promisify } from "node:util";

const run = promisify(execFile);
const hello = Buffer.from("FB01");
const maxCommand = 64;

function packet(text: string) {
    const bytes = Buffer.from(text);
    const header = Buffer.alloc(8);
    header.writeBigUInt64BE(BigInt(bytes.length));
    return Buffer.concat([header, bytes]);
}

// The host process uses an isolated fastboot registry; never select a network target
// or a USB location supplied by the remote client.
export class Fastboot {
    private readonly busy = new Set<string>();
    private readonly stopped = new AbortController();
    constructor(
        readonly binary: string,
        private readonly home: string,
    ) {}

    stop() {
        this.stopped.abort();
    }

    private invoke(args: string[], signal?: AbortSignal) {
        const stop = this.stopped.signal;
        stop.throwIfAborted();
        signal?.throwIfAborted();
        return run(this.binary, args, {
            signal: signal ? AbortSignal.any([signal, stop]) : stop,
            timeout: 8000,
            windowsHide: true,
            maxBuffer: 128 * 1024,
            env: {
                ...process.env,
                HOME: this.home,
                USERPROFILE: this.home,
                FASTBOOT_DEVICE: undefined,
                ANDROID_SERIAL: undefined,
            },
        });
    }

    async scan(signal?: AbortSignal) {
        const { stdout } = await this.invoke(["devices", "-l"], signal);
        const counts = new Map<string, number>();
        for (const line of stdout.split(/\r?\n/)) {
            const serial = /^([\w.-]+)\s+fastboot(?:\s|$)/.exec(line)?.[1];
            if (!serial || /^(?:unknown|0+|emulator-.*)$/i.test(serial)) continue;
            counts.set(serial, (counts.get(serial) ?? 0) + 1);
        }
        return counts;
    }

    private async command(serial: string, command: string, signal: AbortSignal) {
        const variable = /^getvar:([\w.][\w.:-]*)$/.exec(command)?.[1];
        if (!variable && command !== "reboot" && command !== "reboot-bootloader") {
            return packet("FAILOnly getvar and reboot are enabled");
        }
        if (this.busy.has(serial)) return packet("FAILDevice busy");
        this.busy.add(serial);
        try {
            // Recheck the current enumeration, not just the last polling snapshot.
            if ((await this.scan(signal)).get(serial) !== 1)
                return packet("FAILDevice not unique or absent");
            const args = variable
                ? ["getvar", variable]
                : command === "reboot"
                  ? ["reboot"]
                  : ["reboot", "bootloader"];
            const { stderr, stdout } = await this.invoke(["-s", serial, ...args], signal);
            // Some Platform Tools versions report FAILED on stderr but exit with 0.
            const lines = `${stderr}\n${stdout}`.split(/\r?\n/);
            if (
                lines.some(line =>
                    /^(?:getvar:\S+|Rebooting.*?)\s+FAILED\b|^fastboot: error:/i.test(line),
                )
            ) {
                return packet("FAILHost fastboot reported failure");
            }
            if (!variable) return packet("OKAY");
            const prefix = variable + ":";
            const value = lines
                .find(line => line.startsWith(prefix))
                ?.slice(prefix.length)
                .trim();
            if (variable === "all") {
                const marker = "(bootloader) ";
                const info = lines
                    .filter(line => line.startsWith(marker))
                    .map(line => packet("INFO" + line.slice(marker.length)));
                if (info.length) return Buffer.concat([...info, packet("OKAY" + (value ?? ""))]);
            }
            return packet(value === undefined ? "FAILNo variable returned" : "OKAY" + value);
        } catch {
            // Especially for reboot, a timeout is not evidence that nothing happened.
            return packet("FAILHost command failed or timed out; check device state");
        } finally {
            this.busy.delete(serial);
        }
    }

    // Fastboot TCP v1: FB01 followed by 64-bit big-endian length-prefixed packets.
    // Download/data phases are intentionally not implemented by this recovery bridge.
    async serve(socket: Socket, serial: string) {
        const session = new AbortController();
        socket.once("close", () => session.abort());
        socket.setTimeout(20000, () => socket.destroy());
        let ready = false;
        let buffer: Buffer = Buffer.alloc(0);
        try {
            for await (const chunk of socket) {
                buffer = Buffer.concat([buffer, chunk]);
                if (!ready) {
                    if (buffer.length < 4) continue;
                    if (!buffer.subarray(0, 4).equals(hello)) break;
                    socket.write(hello);
                    ready = true;
                    buffer = buffer.subarray(4);
                }
                while (buffer.length >= 8) {
                    const size = Number(buffer.readBigUInt64BE());
                    if (!size || size > maxCommand) return;
                    if (buffer.length < size + 8) break;
                    const cmd = buffer.toString("latin1", 8, size + 8);
                    buffer = buffer.subarray(size + 8);
                    const reply = await this.command(serial, cmd, session.signal);
                    if (socket.destroyed) return;
                    socket.write(reply);
                }
            }
        } catch {
            // A client can disconnect at any point, including during discovery.
        } finally {
            session.abort();
            socket.destroy();
        }
    }
}
