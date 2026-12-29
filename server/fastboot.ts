import { execFile } from "node:child_process";
import type { Socket } from "node:net";
import { promisify } from "node:util";
import { validSerial, type Profiles } from "./profiles.js";
import { exchangeUsb, usbAvailable } from "./fastboot-usb.js";
import type { Report, Check } from "../shared/checks.js";

const run = promisify(execFile);
const hello = Buffer.from("FB01");
const maxCommand = 4096;

function packet(text: string | Buffer) {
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
        private readonly profiles: Profiles,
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
            // The USB interface label can be "Fastboot". Keep the serial case-sensitive.
            const serial = /^([\w.-]+)\s+fastboot(?:\s|$)/i.exec(line)?.[1];
            if (!validSerial(serial)) continue;
            counts.set(serial, (counts.get(serial) ?? 0) + 1);
        }
        return counts;
    }

    private async query(serial: string, variable: string, signal: AbortSignal) {
        const reply = await this.command(serial, `getvar:${variable}`, signal);
        signal.throwIfAborted();
        if (reply.toString("latin1", 8, 12) === "OKAY") return reply.toString("utf8", 12).trim();
    }
    async mode(serial: string, signal: AbortSignal) {
        const value = await this.query(serial, "is-userspace", signal);
        if (value === "yes") return "fastbootd";
        if (value === "no") return "bootloader";
    }
    async check(serial: string, signal: AbortSignal): Promise<Report> {
        function result(name: string, detail?: string): Check {
            return { name, state: detail ? "pass" : "unknown", detail: detail || "未获得有效响应" };
        }
        const product = await this.query(serial, "product", signal);
        const mode = await this.mode(serial, signal);
        return {
            time: Date.now(),
            checks: [
                result("getvar product", product),
                result("getvar is-userspace", mode === "bootloader" ? "Bootloader" : mode),
            ],
        };
    }
    private async command(serial: string, command: string, signal: AbortSignal) {
        // A variable is one literal CLI argument, never an option or a command line.
        const variable = /^getvar:([\w.][\w.:-]*)$/.exec(command)?.[1];
        let request: string[] | Buffer;
        if (variable) request = ["getvar", variable];
        else if (command === "reboot") request = ["reboot"];
        else if (command === "reboot-bootloader") request = ["reboot", "bootloader"];
        else if (command === "reboot-fastboot") request = Buffer.from(command, "latin1");
        else return packet("FAILOnly getvar and reboot are enabled");
        if (this.busy.has(serial)) return packet("FAILDevice busy");
        this.busy.add(serial);
        try {
            if (Buffer.isBuffer(request) && !(await usbAvailable()))
                return packet("FAILreboot-fastboot requires the server's optional usb module");
            // Recheck the current enumeration, not just the last polling snapshot.
            const current = await this.scan(signal);
            const identity = this.profiles.primary(serial);
            if (
                current.get(serial) !== 1 ||
                [...current.keys()].some(
                    other => other !== serial && this.profiles.primary(other) === identity,
                )
            )
                return packet("FAILDevice not unique or absent");
            if (Buffer.isBuffer(request)) {
                // The CLI's `reboot fastboot` probes the mode and waits for a new device.
                // Send only this frame, once, with no CLI fallback on an uncertain result.
                const result = await exchangeUsb(
                    serial,
                    request,
                    AbortSignal.any([signal, this.stopped.signal]),
                );
                return Buffer.concat(result.map(packet));
            }
            const { stderr, stdout } = await this.invoke(["-s", serial, ...request], signal);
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
    async serve(socket: Socket, serial: string, signal: AbortSignal) {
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
                    const reply = await this.command(serial, cmd, signal);
                    if (socket.destroyed) return;
                    socket.write(reply);
                }
            }
        } catch {
            // A client can disconnect at any point, including during discovery.
        } finally {
            socket.destroy();
        }
    }
}
