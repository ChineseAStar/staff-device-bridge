import { once } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import type { AdbTarget } from "../../../shared/wire.js";

interface Forward {
    target: AdbTarget;
    server: Server;
    service: string;
    active: Set<Socket>;
}

function allowed(service: string) {
    return (
        (/^tcp:[1-9]\d{0,4}$/.test(service) && Number(service.slice(4)) <= 65535) ||
        /^localabstract:[\w.-]{1,107}$/.test(service) ||
        (/^jdwp:[1-9]\d{0,9}$/.test(service) && Number(service.slice(5)) <= 0x7fffffff)
    );
}

// Ports belong to one local ADB instance. A new enumeration, even with the
// same serial, must never inherit an old listener or any of its connections.
export class AdbForwards {
    private readonly pending = new Set<Forward>();
    private readonly ports = new Map<number, Forward>();

    constructor(
        private readonly attach: (socket: Socket, target: AdbTarget, service: string) => void,
    ) {}

    list(channel?: string) {
        let text = "";
        for (const [port, { target, service }] of this.ports) {
            if (!channel || target.channel === channel)
                text += `${target.serial} tcp:${port} ${service}\n`;
        }
        return text;
    }

    sync(targets: AdbTarget[]) {
        for (const entry of this.pending) {
            if (!targets.some(t => t.channel === entry.target.channel)) this.pending.delete(entry);
        }
        for (const [port, entry] of this.ports) {
            if (!targets.some(t => t.channel === entry.target.channel)) this.remove(port, entry);
        }
    }

    private remove(port: number, entry: Forward) {
        if (this.ports.get(port) !== entry) return;
        this.ports.delete(port);
        entry.server.close();
        for (const socket of entry.active) socket.destroy();
    }

    async change(target: AdbTarget, command: string) {
        if (command === "killforward-all") {
            for (const entry of this.pending) {
                if (entry.target.channel === target.channel) this.pending.delete(entry);
            }
            for (const [port, entry] of this.ports) {
                if (entry.target.channel === target.channel) this.remove(port, entry);
            }
            return;
        }
        const remove = /^killforward:tcp:([1-9]\d{0,4})$/.exec(command);
        const add = /^forward:(norebind:)?tcp:(0|[1-9]\d{0,4});(.+)$/.exec(command);
        if (!remove && (!add || !allowed(add[3]))) throw Error("unsupported forward");
        const port = Number(remove?.[1] ?? add?.[2]);
        if (port > 65535) throw Error("invalid port");
        const current = this.ports.get(port);
        if (current && current.target.channel !== target.channel)
            throw Error("forward belongs to another device");
        if (!add) {
            if (!current) throw Error("forward not found");
            this.remove(port, current);
            return;
        }
        if (current) {
            if (add[1]) throw Error("cannot rebind existing socket");
            current.service = add[3];
            return;
        }
        if (this.ports.size + this.pending.size >= 128) throw Error("too many forwards");
        const server = createServer(socket => {
            entry.active.add(socket);
            socket.once("close", () => entry.active.delete(socket));
            this.attach(socket, target, entry.service);
        });
        const entry: Forward = { server, target, service: add[3], active: new Set() };
        server.maxConnections = 64;
        this.pending.add(entry);
        try {
            server.listen(port, "127.0.0.1");
            await once(server, "listening");
        } catch {
            this.pending.delete(entry);
            server.close();
            throw Error(`cannot bind 127.0.0.1:${port}`);
        }
        // Revocation and remove-all also invalidate in-flight binds.
        const address = server.address();
        if (!this.pending.delete(entry) || !address || typeof address === "string") {
            server.close();
            throw Error("forward cancelled");
        }
        const bound = address.port;
        server.on("error", () => this.remove(bound, entry));
        this.ports.set(bound, entry);
        return port === 0 ? String(bound) : undefined;
    }
}
