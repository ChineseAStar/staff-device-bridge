import { createServer, type IncomingMessage } from "node:http";
import { extname, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { WebSocketServer, type WebSocket } from "ws";
import type { Action, Dashboard } from "../shared/admin.js";
import type { Devices } from "./devices.js";
import type { Sessions } from "./session.js";
import { mirror } from "./mirror.js";

const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".woff2": "font/woff2",
    ".svg": "image/svg+xml",
    ".png": "image/png",
};
async function parseAction(req: IncomingMessage) {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
        body += chunk;
        if (body.length > 8192) throw Error("请求过长");
    }
    return JSON.parse(body) as Action;
}
export function admin(
    devices: Devices,
    sessions: Sessions,
    port: number,
    secret: string,
    pin: string,
    endpoint: string,
) {
    const host = `127.0.0.1:${port}`;
    const origin = `http://${host}`;
    const web = resolve("web/out");
    const viewers = new Map<WebSocket, { id: string; control: boolean; transport: number }>();
    function refresh() {
        for (const [ws, { id, control, transport }] of viewers) {
            const d = devices.entries.get(id);
            if (d?.transport !== transport || d.state !== "device" || (control && !d.paused))
                ws.terminate();
        }
    }
    function act(data: Action) {
        switch (data.op) {
            case "assign":
                if (!Array.isArray(data.devices) || data.devices.some(d => typeof d !== "string"))
                    break;
                if (
                    data.fastboot !== undefined &&
                    (!Array.isArray(data.fastboot) ||
                        data.fastboot.some(id => typeof id !== "string"))
                )
                    break;
                return sessions.assign(data.client, data.devices, data.fastboot);
            case "revoke":
                return sessions.revoke(data.client);
            case "add":
                if (typeof data.address === "string") return devices.addRemote(data.address);
                break;
            case "forget": {
                if (sessions.owner(data.device)) throw Error("请先撤销授权");
                if (!devices.entries.get(data.device)?.remote) break;
                devices.entries.delete(data.device);
                refresh();
                return;
            }
            case "pause": {
                const d = devices.entries.get(data.device);
                if (!d || typeof data.paused !== "boolean") break;
                d.paused = data.paused;
                sessions.sync();
                refresh();
                return;
            }
        }
        throw Error("无效操作");
    }
    const http = createServer(async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader(
            "Content-Security-Policy",
            `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://${host}; img-src 'self' data:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'`,
        );
        const fail = (status: number, message = "") =>
            res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(message);
        if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin))
            return fail(403);
        const path = req.url?.split("?")[0] || "/";
        if (path.startsWith("/api/")) {
            if (req.headers.authorization !== `Bearer ${secret}`)
                return fail(401, "请通过服务端终端输出的本机链接登录");
            if (path === "/api/action" && req.method === "POST" && req.headers.origin === origin) {
                try {
                    act(await parseAction(req));
                } catch (e) {
                    return fail(400, e instanceof Error ? e.message : "请求失败");
                }
            } else if (path !== "/api/state" || req.method !== "GET") return fail(404);
            const state: Dashboard = {
                pin,
                endpoint,
                adbOnline: devices.online,
                fastbootEnabled: Boolean(devices.fastboot),
                mirror: Boolean(process.env.SCRCPY_SERVER_PATH),
                devices: devices.list(),
                clients: sessions.list(),
            };
            return res
                .writeHead(200, { "Content-Type": "application/json" })
                .end(JSON.stringify(state));
        }
        if (
            req.method !== "GET" ||
            (path !== "/" && (!/^\/_next\/static\/[\w./-]+$/.test(path) || path.includes("..")))
        )
            return fail(404);
        const file = path === "/" ? "index.html" : path.slice(1);
        try {
            const bytes = await readFile(resolve(web, file));
            res.writeHead(200, {
                "Content-Type": types[extname(file)] ?? "application/octet-stream",
            }).end(bytes);
        } catch {
            return fail(404);
        }
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    http.on("upgrade", (req, socket, head) => {
        if (
            !process.env.SCRCPY_SERVER_PATH ||
            req.headers.host !== host ||
            req.headers.origin !== origin ||
            req.headers["sec-websocket-protocol"] !== `admin.${secret}` ||
            !req.url?.startsWith("/api/mirror?")
        )
            return socket.destroy();
        const query = new URL(req.url, origin).searchParams;
        const id = query.get("id") || "";
        const control = query.get("control") === "1";
        const device = devices.entries.get(id);
        if (
            !device?.transport ||
            device.state !== "device" ||
            (control &&
                (!device.paused || [...viewers.values()].some(v => v.id === id && v.control)))
        )
            return socket.destroy();
        const transport = device.transport;
        wss.handleUpgrade(req, socket, head, ws => {
            viewers.set(ws, { id, control, transport });
            ws.on("error", () => ws.terminate());
            ws.once("close", () => viewers.delete(ws));
            mirror(ws, devices.port, transport, control);
        });
    });
    return { http, refresh };
}
