import { createServer, type Server } from "node:http";
import type { Management } from "../shared/admin.js";
import { ipv4Interfaces } from "./settings.js";

export class RemoteAdmin {
    private servers = new Map<Server, string>();
    private error?: string;
    constructor(
        private host: string,
        private port: number,
        private attach: (server: Server, origin: string) => void,
    ) {}
    view(local: boolean): Management {
        return {
            local,
            enabled: this.servers.size > 0,
            sites: local ? [...this.servers.values()] : [],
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
            const origin = new URL(`http://${host}:${this.port}`).origin;
            const server = createServer({ requestTimeout: 15000 });
            server.maxConnections = 64;
            this.attach(server, origin);
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(this.port, host, () => {
                    server.off("error", reject);
                    resolve();
                });
            });
            this.servers.set(server, origin);
            server.on("error", () => {
                this.error = `远程管理监听异常：${origin}`;
                this.close();
            });
        }
        if (!this.servers.size) throw Error("没有可用的远程地址，请检查 --host");
    }
    async start() {
        if (this.host === "127.0.0.1") return;
        try {
            await this.open();
        } catch (error) {
            this.close();
            this.error =
                (error as NodeJS.ErrnoException).code === "EADDRINUSE"
                    ? "远程管理端口已被占用"
                    : "无法开启远程管理，请检查监听地址";
            console.warn(`远程管理未启动：${this.error}`);
        }
    }
}
