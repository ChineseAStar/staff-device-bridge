import { randomUUID } from "node:crypto";
import { createServer, type Server, type IncomingMessage } from "node:http";
import type { AdminAuth } from "./admin-auth.js";
import { RemoteAdmin } from "./remote-admin.js";
import { Mobile } from "./mobile.js";
import { extname, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { WebSocketServer, type WebSocket } from "ws";
import {
    labels,
    usbReturnLabels,
    type Action,
    type Dashboard,
    type Activity,
    type MobileView,
    type WebEntry,
} from "../shared/admin.js";
import type { Devices } from "./devices.js";
import type { Sessions } from "./session.js";
import type { ToolSettings } from "./settings.js";
import { readinessLabels, usbStatusLabels } from "../shared/checks.js";
import { Screens, type WebAccess } from "./screen.js";
import { UsbShellUnconfirmed } from "./usb-web.js";
import { mirror, withMirrorPeer } from "./mirror.js";

const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".woff2": "font/woff2",
    ".svg": "image/svg+xml",
    ".png": "image/png",
};
async function parseBody(req: IncomingMessage, limit = 96 * 1024) {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
        body += chunk;
        if (body.length > limit) throw Error("请求过长");
    }
    return JSON.parse(body);
}
export function admin(
    devices: Devices,
    sessions: Sessions,
    port: number,
    auth: AdminAuth,
    endpoint: string,
    tools: ToolSettings,
) {
    const web = resolve(import.meta.dirname, "web");
    const screens = new Screens(devices, sessions);
    const activity: Activity[] = [];
    const previous = new Map<string, string>();
    function log(device: string, message: string) {
        activity.unshift({ time: Date.now(), device, message });
        if (activity.length > 100) activity.pop();
    }
    const local = new URL(`http://127.0.0.1:${port}`).origin;
    const remote = new RemoteAdmin(tools.network.host, port, (server, origin) =>
        attach(server, origin, "remote"),
    );
    const viewers = new Map<
        WebSocket,
        { id: string; signal: AbortSignal; pair?: string; login?: string; origin: string }
    >();
    // At most one cancellation source per live login. Explicit invalidation
    // cancels immediately; check the clock again before dispatching each step.
    const logins = new Map<string, { origin: string; cancel: AbortController }>();
    function accessFor(login: string, origin: string): WebAccess {
        const valid = () => auth.valid(login, origin);
        if (!valid()) return { valid, signal: AbortSignal.abort() };
        const cancel = logins.get(login)?.cancel ?? new AbortController();
        logins.set(login, { origin, cancel });
        return { valid, signal: cancel.signal };
    }
    function expireAccess() {
        for (const [login, { origin, cancel }] of logins) {
            if (!auth.valid(login, origin)) {
                logins.delete(login);
                cancel.abort(Error("管理会话已结束"));
            }
        }
        for (const [ws, viewer] of viewers) {
            if (viewer.login && !auth.valid(viewer.login, viewer.origin)) ws.terminate();
        }
    }
    setInterval(expireAccess, 1000).unref();
    const mobile = new Mobile(pair => {
        for (const [ws, viewer] of viewers) if (viewer.pair === pair) ws.terminate();
    });
    // One web controller per phone. This never changes client access.
    const controlling = new Set<string>();
    // A batch can wait behind other phones. A controller that started and
    // finished during that wait must invalidate this phone's queued change.
    const batch = new Map<string, string>();
    function batchRevision(hardware: string) {
        if (controlling.has(hardware)) return;
        let revision = batch.get(hardware);
        if (!revision) {
            revision = randomUUID();
            batch.set(hardware, revision);
        }
        return revision;
    }
    function takeControl(hardware: string) {
        batch.delete(hardware);
        controlling.add(hardware);
    }
    function controlled(id: string) {
        const hardware = devices.entries.get(id)?.hardware;
        return !!hardware && controlling.has(hardware);
    }
    function refresh() {
        const grants = sessions.allocations();
        for (const d of devices.entries.values()) {
            const owners = d.hardware ? grants.get(d.hardware) : undefined;
            const mode = sessions.usb.view(d.id);
            const usbStatus = sessions.usb.status(d.id);
            const handback = sessions.usb.returnState(d.id);
            const state = sessions.hostState(d);
            const status = [
                mode ? `${labels.usb} · ${mode === "adb" ? "ADB" : "Fastboot"}` : labels[state],
                usbStatus && usbStatusLabels[usbStatus],
                handback && usbReturnLabels[handback],
                !mode && state === "device" && d.readiness && readinessLabels[d.readiness],
                owners && `授权 ${owners.occupants.length} 个客户端`,
                owners?.exclusive && `独占 ${owners.exclusive.slice(0, 8)}`,
                d.paused ? "已暂停" : "",
            ]
                .filter(Boolean)
                .join(" · ");
            if (previous.get(d.id) !== status) {
                log(d.id, status);
                previous.set(d.id, status);
            }
        }
        for (const [ws, { signal }] of viewers) {
            if (signal.aborted || !tools.scrcpy) ws.terminate();
        }
    }
    function requireHost(id: string) {
        const busy = sessions.usbBusy(id);
        if (busy === "exclusive") throw Error("设备已交给 USB 独占客户端");
        if (busy === "returning") throw Error("请先等待 USB 归还完成");
    }
    async function act(data: Action, access: WebAccess) {
        if (
            (data.op === "createGroup" ||
                data.op === "join" ||
                data.op === "group" ||
                data.op === "deleteGroup") &&
            ("usb" in data || "usbDevices" in data)
        )
            throw Error("权限组不支持 USB 独占");
        if (
            data.op === "check" ||
            data.op === "invite" ||
            data.op === "identity" ||
            data.op === "ping"
        )
            requireHost(data.device);
        switch (data.op) {
            case "createGroup":
                sessions.createGroup(data.group, data.devices, data.fastboot);
                log("", `创建权限组：${data.group}`);
                return;
            case "screen": {
                if (
                    data.action === "timeout" &&
                    data.timeoutMs !== null &&
                    (!Number.isInteger(data.timeoutMs) ||
                        data.timeoutMs < 15000 ||
                        data.timeoutMs > 86400000 ||
                        data.timeoutMs % 1000 !== 0)
                )
                    throw Error("自动休眠时间应为 15 至 86400 的整数秒");
                const target = screens.target(data.device, data.usbWeb, access, data.hostWeb);
                if (controlling.has(target.hardware)) throw Error("设备已有控制会话");
                if (
                    data.batch !== undefined &&
                    (!data.batch || batch.get(target.hardware) !== data.batch)
                )
                    throw Error("设备控制状态已变化，请重新勾选");
                takeControl(target.hardware);
                try {
                    const signal = AbortSignal.any([target.signal, AbortSignal.timeout(10000)]);
                    if (data.action === "stay" || data.action === "restore") {
                        const enabled = data.action === "stay";
                        await screens.stay(target, enabled, signal, data.backup);
                        log(target.id, enabled ? "启用充电常亮" : "恢复原充电常亮设置");
                    } else if (data.action === "timeout") {
                        await screens.timeout(target, data.timeoutMs, signal, data.backup);
                        log(
                            target.id,
                            data.timeoutMs === null
                                ? "恢复原休眠设置"
                                : `自动休眠：${data.timeoutMs / 1000} 秒`,
                        );
                    } else throw Error("无效屏幕操作");
                } finally {
                    controlling.delete(target.hardware);
                }
                return;
            }
            case "connection":
                devices.configureConnections(data.devices, data.policy);
                log(
                    data.devices.length === 1 ? data.devices[0] : "",
                    `已设置 ${data.devices.length} 台远程设备的连接策略`,
                );
                return;
            case "ping":
                return devices.ping(data.device);
            case "network":
                return tools.saveNetwork(data.listener);
            case "mobile":
                return mobile.listen(data.listener, (server, address) =>
                    attach(server, `http://${address}`, "mobile"),
                );
            case "invite":
                if (!tools.scrcpy || devices.entries.get(data.device)?.state !== "device")
                    throw Error("请选择可投屏的在线设备");
                mobile.invite(data.device, data.control);
                log(data.device, data.control ? "生成移动控制邀请" : "生成只读投屏邀请");
                return;
            case "unpair":
                mobile.revoke(data.id);
                return;
            case "profile": {
                const entry = devices.entries.get(data.device);
                if (!entry?.hardware || entry.state === "changed" || entry.state === "conflict")
                    throw Error("请先确认设备身份");
                return devices.profiles.save(entry.hardware, data.alias, data.note);
            }
            case "identity": {
                devices.bind(
                    data.device,
                    data.serial,
                    data.modes,
                    id => sessions.assigned(id) || controlled(id) || !!sessions.usbBusy(id),
                );
                log(data.device, data.modes ? "已确认多模式身份" : "已解除多模式关联");
                return;
            }
            case "extensions": {
                sessions.setExtensions(data.client, data.device, data.rules, data.leaseRevision);
                log(data.device, `更新 ADB 厂商扩展授权：${data.rules.adb.length} 条`);
                return;
            }
            case "check": {
                await devices.check(data.device);
                log(data.device, "完成当前模式只读自检");
                return;
            }
            case "configure": {
                await tools.save(data.config);
                sessions.sync();
                return;
            }
            case "exclusive":
                sessions.setExclusive(data.device, data.client, data.leaseRevision);
                log(
                    data.device,
                    data.client ? `临时独占 ${data.client.slice(0, 8)}` : "已解除独占",
                );
                return;
            case "join":
            case "group":
            case "deleteGroup":
                sessions.changeGroup(data);
                log(
                    "",
                    { join: "批准入组", group: "更新权限组", deleteGroup: "删除权限组" }[data.op] +
                        `：${data.group}`,
                );
                return;
            case "assign":
                if (!Array.isArray(data.devices) || data.devices.some(d => typeof d !== "string"))
                    break;
                if (
                    data.fastboot !== undefined &&
                    (!Array.isArray(data.fastboot) ||
                        data.fastboot.some(id => typeof id !== "string"))
                )
                    break;
                if (
                    data.usbDevices !== undefined &&
                    (!Array.isArray(data.usbDevices) ||
                        data.usbDevices.some(id => typeof id !== "string"))
                )
                    break;
                return sessions.assign(
                    data.client,
                    data.devices,
                    data.fastboot,
                    data.usb,
                    data.usbDevices,
                    data.revision,
                );
            case "revoke":
                return sessions.revoke(data.client);
            case "add":
                if (typeof data.address === "string") return devices.addRemote(data.address);
                break;
            case "forget": {
                if (sessions.assigned(data.device)) throw Error("请先撤销授权");
                if (!devices.entries.get(data.device)?.remote) break;
                for (const pair of mobile.view?.pairs ?? [])
                    if (pair.device === data.device) mobile.revoke(pair.id);
                devices.forget(data.device);
                previous.delete(data.device);
                return;
            }
            case "pause": {
                const d = devices.entries.get(data.device);
                if (!d || typeof data.paused !== "boolean") break;
                sessions.pause(d.id, data.paused);
                return;
            }
        }
        throw Error("无效操作");
    }
    const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    function attach(http: Server, origin: string, mode: WebEntry) {
        const host = new URL(origin).host;
        const paired = mode === "mobile";
        http.on("request", async (req, res) => {
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("X-Frame-Options", "DENY");
            res.setHeader("X-Content-Type-Options", "nosniff");
            res.setHeader("Referrer-Policy", "no-referrer");
            res.setHeader(
                "Content-Security-Policy",
                `default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://${host}; img-src 'self' data:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'`,
            );
            const fail = (status: number, message = "") =>
                res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(message);
            if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin))
                return fail(403);
            const path = req.url?.split("?")[0] || "/";
            if (path === "/api/entry" && req.method === "GET")
                return res
                    .writeHead(200, { "Content-Type": "application/json" })
                    .end(JSON.stringify({ mode }));
            if (path.startsWith("/api/") && paired) {
                const auth = req.headers.authorization;
                if (!auth?.startsWith("Bearer ")) return fail(401);
                const token = auth.slice(7);
                if (
                    path === "/api/pair" &&
                    req.method === "POST" &&
                    req.headers.origin === origin
                ) {
                    const session = mobile.redeem(token, req.socket.remoteAddress || "unknown");
                    if (!session) return fail(401, "配对链接已过期或已使用");
                    return res.writeHead(200, { "Content-Type": "text/plain" }).end(session);
                }
                const pair = mobile.authorize(token);
                if (!pair) return fail(401, "配对已失效，请重新扫码");
                if (path !== "/api/state" || req.method !== "GET") return fail(403);
                const d = devices.entries.get(pair.device);
                if (!d) return fail(403);
                const online = d.state === "device" && !sessions.usbBusy(d.id) && !!tools.scrcpy;
                const view: MobileView = {
                    device: d.id,
                    name:
                        (d.hardware && devices.profiles.get(d.hardware)?.alias) ||
                        d.model ||
                        "Android",
                    online,
                    hostWeb: online ? devices.webSession(d.id).generation : undefined,
                    control: pair.control,
                    controlled: controlled(d.id),
                };
                return res
                    .writeHead(200, { "Content-Type": "application/json" })
                    .end(JSON.stringify(view));
            }
            if (path.startsWith("/api/")) {
                const address = req.socket.remoteAddress ?? "unknown";
                const post = req.method === "POST" && req.headers.origin === origin;
                if (post && path === "/api/login") {
                    try {
                        const { password, remember } = await parseBody(req, 2048);
                        const session = await auth.login(origin, address, password, remember);
                        if (session === "busy") return fail(429, "登录过于频繁，请一分钟后重试");
                        if (!session) return fail(401, "管理密码不正确");
                        expireAccess();
                        return res.writeHead(200, { "Content-Type": "text/plain" }).end(session);
                    } catch {
                        return fail(400, "无法登录，请检查请求和设置目录权限");
                    }
                }
                const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
                const login = auth.authorize(origin, token);
                if (!login) return fail(401, "请重新登录管理页面");
                if (post && path === "/api/logout") {
                    try {
                        auth.logout(login);
                        expireAccess();
                        return res.writeHead(204).end();
                    } catch {
                        return fail(400, "退出失败，请检查设置目录权限");
                    }
                }
                function requestAccess(): WebAccess {
                    const session = accessFor(login!, origin);
                    const cancel = new AbortController();
                    res.once("close", () => cancel.abort(Error("管理请求已断开")));
                    return {
                        signal: AbortSignal.any([session.signal, cancel.signal]),
                        valid: () => !res.destroyed && session.valid(),
                    };
                }
                if (path === "/api/shell" && post) {
                    try {
                        const { device, command, usbWeb, hostWeb } = await parseBody(req, 16384);
                        if (!auth.valid(login, origin)) return fail(401);
                        if (res.destroyed) return;
                        const target = screens.target(device, usbWeb, requestAccess(), hostWeb);
                        if (
                            typeof command !== "string" ||
                            !command.trim() ||
                            command.includes("\0") ||
                            Buffer.byteLength(command) > 4096
                        )
                            return fail(400, "无效的 Shell 命令");
                        let result;
                        try {
                            result = await screens.shell(target, command);
                        } catch (error) {
                            if (error instanceof UsbShellUnconfirmed)
                                log(device, "USB 终端未收到退出码，执行结果未知");
                            throw error;
                        }
                        log(device, `ADB Shell 已返回，退出码 ${result.exit}`);
                        if (!auth.valid(login, origin)) return fail(401);
                        return res
                            .writeHead(200, { "Content-Type": "application/json" })
                            .end(JSON.stringify(result));
                    } catch (error) {
                        if (res.destroyed) return;
                        if (!auth.valid(login, origin)) return fail(401);
                        return fail(
                            400,
                            error instanceof Error && !(error instanceof SyntaxError)
                                ? error.message
                                : "无效的 Shell 请求",
                        );
                    }
                }
                if (path === "/api/action" && post) {
                    try {
                        const action: Action = await parseBody(req);
                        if (!auth.valid(login, origin)) return fail(401);
                        if (action.op === "management") {
                            const session = await auth.changePassword(
                                login,
                                origin,
                                address,
                                action.currentPassword,
                                action.password,
                            );
                            res.setHeader("X-Admin-Session", session);
                            expireAccess();
                            log("", "管理密码已更新");
                        } else {
                            if (res.destroyed) return;
                            await act(action, requestAccess());
                            if (!auth.valid(login, origin)) return fail(401);
                        }
                        refresh();
                    } catch (e) {
                        if (res.destroyed) return;
                        if (!auth.valid(login, origin)) return fail(401);
                        return fail(400, e instanceof Error ? e.message : "请求失败");
                    }
                } else if (path === "/api/detect" && post) {
                    try {
                        const detected = await tools.detect();
                        return res
                            .writeHead(200, { "Content-Type": "application/json" })
                            .end(JSON.stringify(detected));
                    } catch {
                        return fail(400, "重新检测失败，请检查工具配置");
                    }
                } else if (path !== "/api/state" || req.method !== "GET") return fail(404);
                else if (req.headers["x-admin-active"] === "1") {
                    try {
                        auth.renew(login, origin);
                    } catch {
                        return fail(503, "登录续期保存失败，请检查设置目录权限");
                    }
                }
                const active =
                    !post && req.headers["x-admin-active"] === "1"
                        ? accessFor(login, origin)
                        : undefined;
                const grants = sessions.allocations();
                const state: Dashboard = {
                    endpoint,
                    management: remote.view(mode === "local"),
                    network: tools.network,
                    mobile: mobile.view,
                    adbOnline: devices.online,
                    fastbootEnabled: Boolean(devices.fastboot),
                    usbEnabled: sessions.usbEnabled,
                    mirror: Boolean(tools.scrcpy),
                    tools: tools.view,
                    activity,
                    devices: devices.list().map(d => {
                        const serial = devices.entries.get(d.id)?.hardware;
                        const row = serial ? grants.get(serial) : undefined;
                        const usbMode = sessions.usb.view(d.id);
                        const state = usbMode ? "usb" : sessions.hostState(d);
                        const usbBusy = !!sessions.usbBusy(d.id);
                        const hostWeb =
                            state === "device" && !usbBusy
                                ? devices.webSession(d.id).generation
                                : undefined;
                        const usbWeb =
                            usbMode === "adb" ? sessions.usbWeb(d.id)?.route.generation : undefined;
                        const screen =
                            usbBusy && !usbWeb
                                ? undefined
                                : screens.view(d, active, usbWeb, hostWeb);
                        return {
                            ...d,
                            state,
                            readiness: state === "device" ? d.readiness : undefined,
                            detachedSibling: state === "device" ? d.detachedSibling : undefined,
                            usbBusy,
                            usbMode,
                            usbWeb,
                            hostWeb,
                            usbStatus: sessions.usb.status(d.id),
                            usbReturn: sessions.usb.returnState(d.id),
                            screen:
                                screen && serial
                                    ? { ...screen, batch: batchRevision(serial) }
                                    : undefined,
                            controlled: controlled(d.id),
                            allocated: !!row,
                            occupants: row?.occupants ?? [],
                            exclusive: row?.exclusive,
                        };
                    }),
                    groups: sessions.groups(),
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
        http.on("upgrade", (req, socket, head) => {
            const scrcpy = tools.scrcpy;
            const protocol = req.headers["sec-websocket-protocol"];
            const pair =
                paired && protocol?.startsWith("mobile.")
                    ? mobile.authorize(protocol.slice(7))
                    : undefined;
            const login =
                !paired && protocol?.startsWith("admin.")
                    ? auth.authorize(origin, protocol.slice(6))
                    : undefined;
            if (
                !scrcpy ||
                req.headers.host !== host ||
                req.headers.origin !== origin ||
                (paired ? !pair : !login) ||
                !req.url?.startsWith("/api/mirror?")
            )
                return socket.destroy();
            const query = new URL(req.url, origin).searchParams;
            const id = query.get("id") || "";
            const control = query.get("control") === "1";
            if (
                (paired && query.has("usbWeb")) ||
                (pair &&
                    (pair.device !== id ||
                        (control && !pair.control) ||
                        [...viewers.values()].filter(v => v.pair === pair.id).length >= 2)) ||
                (control && controlled(id))
            )
                return socket.destroy();
            const access = login
                ? accessFor(login, origin)
                : { signal: new AbortController().signal, valid: () => !!pair };
            let target;
            try {
                target = screens.target(
                    id,
                    query.get("usbWeb") ?? undefined,
                    access,
                    query.get("hostWeb") ?? undefined,
                );
            } catch {
                return socket.destroy();
            }
            const { transport, hardware, usb } = target;
            const signal = AbortSignal.any([target.signal, access.signal]);
            wss.handleUpgrade(req, socket, head, ws => {
                if (control) {
                    takeControl(hardware);
                    log(id, pair ? "开始移动端控制" : "开始人工控制");
                }
                viewers.set(ws, { id, signal, pair: pair?.id, login, origin });
                ws.on("error", () => ws.terminate());
                let responsive = true;
                ws.on("pong", () => {
                    responsive = true;
                });
                const timer = setInterval(() => {
                    if (!responsive) return ws.terminate();
                    responsive = false;
                    ws.ping();
                }, 15000);
                ws.once("close", () => {
                    clearInterval(timer);
                    viewers.delete(ws);
                    if (control) {
                        controlling.delete(hardware);
                        log(id, "结束人工控制");
                    }
                });
                const software = query.get("decoder") === "software";
                if (usb) {
                    withMirrorPeer(ws, signal, (peer, live) =>
                        usb.channel.mirror(
                            usb.route,
                            peer,
                            control,
                            scrcpy,
                            software,
                            live,
                            access.valid,
                        ),
                    );
                } else {
                    mirror(
                        ws,
                        devices.port,
                        transport,
                        control,
                        scrcpy,
                        software,
                        signal,
                        devices.contact(id),
                    );
                }
            });
        });
    }
    const http = createServer();
    attach(http, local, "local");
    return { http, refresh, remote, url: `${local}/` };
}
