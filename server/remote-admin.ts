import { X509Certificate } from "node:crypto";
import { createServer, type Server } from "node:https";
import type { Action, Management } from "../shared/admin.js";
import type { AdminAuth } from "./admin-auth.js";
import { ipv4Interfaces } from "./settings.js";
import { certificate } from "./web-certificate.js";

// Keep loopback HTTP separate: never expose the bootstrap page over plain HTTP
// on a LAN socket, even when the device listener binds to all interfaces.
export class RemoteAdmin {
    private servers = new Map<Server, Management["sites"][number]>();
    private changing = false;
    private error?: string;
    constructor(
        private home: string,
        private host: string,
        private port: number,
        private auth: AdminAuth,
        private attach: (server: Server, origin: string) => void,
    ) {}
    view(local: boolean): Management {
        return {
            local,
            configured: this.auth.configured,
            enabled: this.auth.enabled,
            sites: local && this.auth.enabled ? [...this.servers.values()] : [],
            error: local ? this.error : undefined,
        };
    }
    private close() {
        for (const server of this.servers.keys()) {
            server.close();
            server.closeAllConnections();
        }
        this.servers.clear();
    }
    private async open() {
        const hosts = this.host === "0.0.0.0" ? ipv4Interfaces().map(i => i.host) : [this.host];
        for (const host of hosts) {
            if (host === "127.0.0.1") continue;
            let tls;
            try {
                tls = await certificate(this.home, host, "admin");
            } catch {
                throw Error("请检查管理证书 admin.crt、admin.key 及设置目录权限");
            }
            const leaf = new X509Certificate(tls.cert);
            if (!leaf.checkIP(host)) {
                if (this.host === "0.0.0.0" && !tls.generated) continue;
                throw Error("管理证书与监听 IP 不匹配");
            }
            if (Date.now() < Date.parse(leaf.validFrom) || Date.now() >= Date.parse(leaf.validTo))
                throw Error("管理证书尚未生效或已过期");
            const origin = new URL(`https://${host}:${this.port}`).origin;
            const server = createServer({
                key: tls.key,
                cert: tls.cert,
                minVersion: "TLSv1.2",
                handshakeTimeout: 8000,
                requestTimeout: 15000,
            });
            server.maxConnections = 64;
            this.attach(server, origin);
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(this.port, host, () => {
                    server.off("error", reject);
                    resolve();
                });
            });
            this.servers.set(server, {
                origin,
                fingerprint: leaf.fingerprint256,
                publicCert: tls.generated ? leaf.toString() : undefined,
            });
            server.on("error", () => {
                this.error = `远程管理监听异常：${origin}`;
                this.close();
            });
        }
        if (!this.servers.size) throw Error("没有可用的远程地址，请检查 --host 和证书覆盖的 IPv4");
    }
    async start() {
        if (!this.auth.enabled) return;
        try {
            await this.listen();
        } catch (error) {
            this.error = (error as Error).message;
            console.warn(`远程管理未启动：${this.error}`);
        }
    }
    private async listen() {
        try {
            await this.open();
        } catch (error) {
            this.close();
            if ((error as NodeJS.ErrnoException).code === "EADDRINUSE")
                throw Error("远程管理端口已被占用");
            if (error instanceof Error && !("code" in error)) throw error;
            throw Error("无法开启远程管理，请检查证书及监听地址");
        }
    }
    async configure(id: string, action: Extract<Action, { op: "management" }>) {
        if (this.changing || typeof action.enabled !== "boolean")
            throw Error("请检查设置或稍后重试");
        this.changing = true;
        const opening = action.enabled && !this.servers.size;
        try {
            if (opening) await this.listen();
            const session = await this.auth.configure(
                id,
                action.enabled,
                action.password,
                action.currentPassword,
            );
            if (!action.enabled) this.close();
            this.error = undefined;
            return session;
        } catch (error) {
            if (opening) this.close();
            throw error;
        } finally {
            this.changing = false;
        }
    }
}
