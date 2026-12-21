import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { createServer, type Server } from "node:https";
import { certificate } from "./web-certificate.js";
import type { Listener, MobileAccess, Pairing } from "../shared/admin.js";
import { validateListener } from "./settings.js";

const token = () => randomBytes(32).toString("hex");
export class Mobile {
    private server?: Server;
    private opening = false;
    private identity?: Omit<MobileAccess, "pairs" | "invite">;
    private pending?: { code: string; pair: Pairing };
    private sessions = new Map<string, Pairing>();
    constructor(
        private home: string,
        private disconnect: (id: string) => void,
    ) {
        setInterval(() => this.expire(), 1000).unref();
    }
    get view(): MobileAccess | undefined {
        if (!this.identity) return;
        this.expire();
        const pairs = [...this.sessions.values()];
        if (this.pending) pairs.push(this.pending.pair);
        return {
            ...this.identity,
            pairs,
            invite: this.pending && `${this.identity.origin}/#pair=${this.pending.code}`,
        };
    }
    async listen(listener: Listener | null, attach: (server: Server, host: string) => void) {
        if (this.opening) throw Error("正在开启移动访问");
        if (listener === null) {
            this.close();
            return;
        }
        if (this.server) throw Error("请先关闭移动访问");
        validateListener(listener);
        this.opening = true;
        try {
            const { host, port } = listener;
            const { key, cert, generated } = await certificate(this.home, host, "mobile");
            const leaf = new X509Certificate(cert);
            if (
                !leaf.checkIP(host) ||
                Date.now() < Date.parse(leaf.validFrom) ||
                Date.now() >= Date.parse(leaf.validTo)
            )
                throw Error("移动端证书不匹配此 IP 或已过期");
            const server = createServer({
                key,
                cert,
                minVersion: "TLSv1.2",
                handshakeTimeout: 8000,
            });
            server.maxConnections = 64;
            const address = `${host}:${port}`;
            attach(server, address);
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(port, host, () => {
                    server.off("error", reject);
                    resolve();
                });
            });
            server.on("error", () => {
                if (this.server === server) this.close();
            });
            this.server = server;
            this.identity = {
                origin: `https://${address}`,
                fingerprint: leaf.fingerprint256,
                generated,
                publicCert: generated ? leaf.toString() : undefined,
            };
        } finally {
            this.opening = false;
        }
    }
    private close() {
        this.pending = undefined;
        for (const pair of this.sessions.values()) this.revoke(pair.id);
        this.server?.close();
        this.server?.closeAllConnections();
        this.server = undefined;
        this.identity = undefined;
    }
    invite(device: string, control: boolean) {
        if (!this.server || typeof control !== "boolean" || this.sessions.size >= 16)
            throw Error("请开启移动访问，最多同时配对 16 个浏览器");
        this.pending = {
            code: token(),
            pair: { device, control, id: randomUUID(), expires: Date.now() + 120000 },
        };
    }
    redeem(code: string, address: string) {
        const invite = this.pending;
        if (!invite || invite.code !== code || invite.pair.expires <= Date.now()) return;
        this.pending = undefined;
        const session = token();
        this.sessions.set(session, { ...invite.pair, address, expires: Date.now() + 8 * 3600000 });
        return session;
    }
    authorize(session: string) {
        const pair = this.sessions.get(session);
        if (pair && pair.expires > Date.now()) return pair;
    }
    private expire() {
        if (this.pending && this.pending.pair.expires <= Date.now()) this.pending = undefined;
        for (const pair of this.sessions.values())
            if (pair.expires <= Date.now()) this.revoke(pair.id);
    }
    revoke(id: string) {
        if (this.pending?.pair.id === id) this.pending = undefined;
        for (const [session, pair] of this.sessions) {
            if (pair.id !== id) continue;
            this.sessions.delete(session);
            this.disconnect(id);
        }
    }
}
