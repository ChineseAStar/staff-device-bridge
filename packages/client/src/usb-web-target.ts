import { randomBytes } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { adbList } from "./status.js";
import type { UsbWebTarget } from "./usb-client.js";

export function adbRows(list: string) {
    return list.split("\n").map(line => line.trim().split(/\s+/));
}

// Object identity pins an uninterrupted observation, even if the same daemon
// reports the same transport number again after an offline/ambiguous frame.
export type UsbObservation = { transport: number };

export class UsbWebTracker {
    private readonly socket: Socket;
    private observed?: UsbObservation;
    private grant?: { web: string; revoke: AbortController; bootId?: string };

    constructor(
        private readonly port: number,
        private readonly serial: string,
        private readonly path: string,
        private readonly active: AbortSignal,
        private readonly current: () => boolean,
        private readonly lost: () => void,
    ) {
        const socket = (this.socket = createConnection({ host: "127.0.0.1", port }));
        active.addEventListener("abort", this.close, { once: true });
        socket.on("error", this.close).once("end", this.close).once("close", this.close);
        socket.setTimeout(4000, this.close);
        let accepted = false;
        let first = true;
        let buffer = Buffer.alloc(0);
        socket.on("data", chunk => {
            buffer = Buffer.concat([buffer, chunk]);
            while (buffer.length >= 4 && this.live) {
                const header = buffer.toString("utf8", 0, 4);
                if (!accepted) {
                    if (header !== "OKAY") return this.close();
                    accepted = true;
                    buffer = buffer.subarray(4);
                    continue;
                }
                if (!/^[0-9a-f]{4}$/i.test(header)) return this.close();
                const end = 4 + parseInt(header, 16);
                if (buffer.length < end) break;
                this.observe(this.transport(adbRows(buffer.toString("utf8", 4, end))));
                first = false;
                buffer = buffer.subarray(end);
            }
            // Idle subscriptions are normal. Bound only the handshake and partial frames.
            socket.setTimeout(first || buffer.length ? 4000 : 0);
        });
        const request = "host:track-devices-l";
        socket.write(request.length.toString(16).padStart(4, "0") + request);
    }

    get live() {
        if (this.socket.destroyed) return false;
        if (!this.active.aborted && this.current()) return true;
        // Never adopt a replacement guardian session, even with identical rows.
        this.close();
        return false;
    }

    close = () => {
        this.active.removeEventListener("abort", this.close);
        this.socket.destroy();
        this.observe(undefined);
    };

    private transport(rows: string[][]) {
        const matches = rows.filter(row => row[0] === this.serial);
        const row = matches[0];
        if (matches.length !== 1 || row[1] !== "device") return;
        const paths = row.filter(field => field.startsWith("usb:"));
        const ids = row.filter(field => field.startsWith("transport_id:"));
        if (
            paths.length !== 1 ||
            paths[0] !== this.path ||
            ids.length !== 1 ||
            !/^transport_id:[1-9]\d*$/.test(ids[0])
        )
            return;
        const transport = Number(ids[0].slice(13));
        // Offline and malformed rows still count towards uniqueness.
        if (
            !Number.isSafeInteger(transport) ||
            rows.some(
                other =>
                    other !== row &&
                    other.some(
                        field =>
                            field === this.path ||
                            (field.startsWith("transport_id:") &&
                                Number(field.slice(13)) === transport),
                    ),
            )
        )
            return;
        return transport;
    }

    private revoke() {
        const grant = this.grant;
        this.grant = undefined;
        grant?.revoke.abort();
        return !!grant;
    }

    private observe(transport?: number) {
        if (transport === this.observed?.transport) return;
        this.observed = transport === undefined ? undefined : { transport };
        if (this.revoke()) this.lost();
    }

    match(rows: string[][]) {
        if (this.live && this.observed && this.transport(rows) === this.observed.transport)
            return this.observed;
        if (this.revoke()) this.lost();
    }

    // Called only by the ordinary monitor. A new tracker frame cannot by itself
    // authorize a route or adopt a probe started against a previous observation.
    confirm(observed?: UsbObservation, bootId?: string) {
        if (!observed || observed !== this.observed || !this.live) return this.revoke();
        if (this.grant && (!bootId || !this.grant.bootId || bootId === this.grant.bootId)) {
            this.grant.bootId ??= bootId;
            return false;
        }
        this.revoke();
        this.grant = {
            web: randomBytes(12).toString("hex"),
            revoke: new AbortController(),
            bootId,
        };
        return true;
    }

    get web() {
        return this.live ? this.grant?.web : undefined;
    }

    target(web: string): UsbWebTarget | undefined {
        const grant = this.grant;
        if (!grant || grant.web !== web || !this.observed || !this.live) return;
        const { transport } = this.observed;
        const { signal } = grant.revoke;
        return {
            port: this.port,
            transport,
            signal,
            verify: async caller => {
                const check = AbortSignal.any([caller, signal, AbortSignal.timeout(4000)]);
                try {
                    check.throwIfAborted();
                    if (!this.live) throw Error("USB mount lost");
                    const list = await adbList(this.port, check, true);
                    check.throwIfAborted();
                    if (
                        !this.live ||
                        this.grant !== grant ||
                        this.transport(adbRows(list)) !== transport
                    )
                        throw Error("USB transport changed");
                } catch (error) {
                    if (!caller.aborted && this.grant === grant) this.close();
                    throw error;
                }
            },
        };
    }
}
