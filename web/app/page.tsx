"use client";
import { useEffect, useRef, useState } from "react";
import type { Action, Dashboard, DeviceView, WebEntry } from "../../shared/admin";
import { clientCommand } from "../../shared/client";
import Clients from "./Clients";
import Device from "./Device";
import { BatchKeepAlive } from "./KeepAlive";
import Tools from "./Tools";
import Network from "./Network";
import Mobile from "./Mobile";
import Login from "./Login";
import { adminToken, adminHeaders, replaceLogin, clearLogin } from "./adminSession";

const pages = ["设备管理", "客户端", "活动记录", "设置"] as const;
const filters = ["全部", "在线", "使用中", "空闲", "异常", "USB", "远程 ADB"] as const;
type Filter = (typeof filters)[number];
function matches(filter: Filter, d: DeviceView) {
    const used = d.controlled || !!d.occupant;
    const online = d.state === "device" || d.state === "fastboot";
    switch (filter) {
        case "在线":
            return online;
        case "使用中":
            return used;
        case "空闲":
            return online && !used && !d.paused;
        case "异常":
            return !online;
        case "USB":
            return !d.remote;
        case "远程 ADB":
            return d.remote;
        default:
            return true;
    }
}
export default function Home() {
    const [entry, setEntry] = useState<WebEntry>();
    const [loggedIn, setLogin] = useState(false);
    const [error, fail] = useState(false);
    useEffect(() => {
        if (entry) return;
        const controller = new AbortController();
        async function start() {
            try {
                const response = await fetch("/api/entry", { signal: controller.signal });
                if (!response.ok) throw Error();
                const info = await response.json();
                if (controller.signal.aborted) return;
                if (info.mode !== "mobile") {
                    const key = location.hash.slice(1);
                    if (/^[a-f0-9]{64}$/.test(key)) {
                        history.replaceState(null, "", "/");
                    }
                    setLogin(!!adminToken());
                }
                setEntry(info.mode);
            } catch {
                if (!controller.signal.aborted) fail(true);
            }
        }
        void start();
        return () => controller.abort();
    }, [entry]);
    if (error)
        return (
            <main>
                <p role="alert">无法连接管理服务，请刷新页面重试。</p>
            </main>
        );
    if (!entry) return null;
    if (entry === "mobile") return <Mobile />;
    if (!loggedIn) return <Login ready={() => setLogin(true)} />;
    return (
        <Admin
            expired={() => {
                clearLogin();
                setLogin(false);
                setEntry(undefined);
            }}
        />
    );
}
function Admin({ expired }: { expired: () => void }) {
    const [page, show] = useState<(typeof pages)[number]>("设备管理");
    const [filter, setFilter] = useState<Filter>("全部");
    const [query, search] = useState("");
    const [batch, select] = useState<Set<string>>();
    const [copy, setCopy] = useState("");
    const [localPackage, local] = useState(false);
    const [includePin, pin] = useState(false);
    const [target, choose] = useState("");
    const [group, setGroup] = useState("");
    const [adding, add] = useState(false);
    const [data, set] = useState<Dashboard>();
    const [fault, error] = useState("");
    const [address, edit] = useState("");
    const busy = useRef(false);
    const rev = useRef(0);
    const load: (action?: Action) => Promise<boolean> = async action => {
        if (busy.current) return false;
        const current = ++rev.current;
        const token = adminToken();
        busy.current = !!action;
        try {
            const response = await fetch(action ? "/api/action" : "/api/state", {
                method: action ? "POST" : "GET",
                headers:
                    !action && !document.hidden
                        ? { ...adminHeaders(), "X-Admin-Active": "1" }
                        : adminHeaders(),
                body: action && JSON.stringify(action),
                signal: AbortSignal.timeout(
                    action?.op === "check"
                        ? 40000
                        : action?.op === "configure" || action?.op === "management"
                          ? 30000
                          : 5000,
                ),
            });
            if (current !== rev.current) return false;
            if (response.status === 401 && token === adminToken()) {
                expired();
                return false;
            }
            if (!response.ok) {
                const message = await response.text();
                if (action && (response.status === 400 || response.status === 403)) {
                    alert(message);
                    return false;
                }
                throw Error(message || "管理服务不可用");
            }
            const session = response.headers.get("X-Admin-Session");
            if (token && session) replaceLogin(token, session);
            const state = await response.json();
            if (current !== rev.current) return false;
            set(state);
            error("");
            return true;
        } catch (e) {
            if (current === rev.current) {
                if (location.protocol === "https:") set(undefined);
                error(e instanceof Error ? e.message : "请求失败");
            }
            return false;
        } finally {
            if (current === rev.current) busy.current = false;
        }
    };
    useEffect(() => {
        let stop = false;
        let timer: number;
        async function poll() {
            await load();
            if (!stop) timer = window.setTimeout(poll, 2000);
        }
        void poll();
        return () => {
            stop = true;
            clearTimeout(timer);
        };
    }, []);
    const pending = data?.clients.filter(c => !c.approved && c.online).length;
    const list =
        data?.devices.filter(
            d =>
                matches(filter, d) &&
                [
                    d.alias,
                    d.model,
                    d.serial,
                    d.modes?.bootloader,
                    d.modes?.fastbootd,
                    d.note,
                    d.id.slice(0, 8),
                ]
                    .join(" ")
                    .toLowerCase()
                    .includes(query.trim().toLowerCase()),
        ) ?? [];
    const remotes = list.filter(d => d.remote);
    const selected = remotes.filter(d => batch?.has(d.id));
    // A selection is a snapshot, not a rule for future matches. Drop hidden IDs permanently.
    if (batch && (data?.limited || page !== "设备管理")) select(undefined);
    else if (batch && selected.length !== batch.size) select(new Set(selected.map(d => d.id)));
    // The active listener can differ from saved settings until the next restart.
    const wildcard = data?.endpoint.startsWith("0.0.0.0:");
    const hosts = data?.network.hosts ?? [];
    const host = hosts.includes(target)
        ? target
        : (hosts.find(h => h !== "127.0.0.1") ?? "127.0.0.1");
    const endpoint = wildcard ? data?.endpoint.replace("0.0.0.0", host) : data?.endpoint;
    const args = clientCommand(
        endpoint ?? "",
        localPackage,
        includePin ? data?.pin : undefined,
        group,
    );
    return (
        <main>
            <header className="row">
                <h1>Staff Device Bridge</h1>
                <div className="actions">
                    <span className={data?.adbOnline && !fault ? "tag ok" : "tag"}>
                        {fault
                            ? "管理连接异常"
                            : !data
                              ? "连接中"
                              : data.adbOnline
                                ? "ADB 已连接"
                                : "等待本机 ADB"}
                    </span>
                    {data && (
                        <button
                            onClick={async () => {
                                try {
                                    const response = await fetch("/api/logout", {
                                        method: "POST",
                                        headers: adminHeaders(),
                                        signal: AbortSignal.timeout(5000),
                                    });
                                    if (!response.ok && response.status !== 401) throw Error();
                                    expired();
                                } catch {
                                    alert("退出失败，请检查管理连接后重试");
                                }
                            }}
                        >
                            退出登录
                        </button>
                    )}
                </div>
            </header>
            {fault && <p role="alert">{fault}</p>}
            {data && (
                <div className="columns">
                    <nav>
                        {pages.map(item => (
                            <button
                                key={item}
                                aria-current={page === item ? "page" : undefined}
                                onClick={() => show(item)}
                            >
                                {item}
                                {item === "客户端" && !!pending && (
                                    <span className="badge">{pending}</span>
                                )}
                            </button>
                        ))}
                    </nav>
                    {page === "设备管理" && (
                        <section>
                            <div className="row sectionTitle">
                                <h2>设备 · {data.devices.length}</h2>
                                {!data.limited && (
                                    <button onClick={() => add(!adding)}>
                                        {adding ? "取消添加" : "添加远程设备"}
                                    </button>
                                )}
                            </div>
                            {adding && (
                                <form
                                    className="actions"
                                    onSubmit={async e => {
                                        e.preventDefault();
                                        if (await load({ op: "add", address: address.trim() })) {
                                            edit("");
                                            add(false);
                                        }
                                    }}
                                >
                                    <input
                                        aria-label="远程 ADB 地址"
                                        placeholder="已授权的 IPv4:端口"
                                        value={address}
                                        onChange={e => edit(e.target.value)}
                                        required
                                    />
                                    <button>添加远程 ADB</button>
                                </form>
                            )}
                            <input
                                type="search"
                                aria-label="搜索设备"
                                placeholder="搜索设备名称、型号、序列号或备注"
                                value={query}
                                onChange={e => search(e.target.value)}
                            />
                            <div className="filters">
                                {filters.map(f => (
                                    <button
                                        key={f}
                                        aria-pressed={f === filter}
                                        onClick={() => setFilter(f)}
                                    >
                                        {f} {data.devices.filter(d => matches(f, d)).length}
                                    </button>
                                ))}
                                {!data.limited && !batch && remotes.length > 0 && (
                                    <button onClick={() => select(new Set())}>批量设置保活</button>
                                )}
                            </div>
                            {!data.limited && batch && (
                                <BatchKeepAlive
                                    remotes={remotes}
                                    selected={selected}
                                    select={select}
                                    submit={load}
                                />
                            )}
                            {!data.mirror && <p>投屏不可用，请在设置中检查 scrcpy-server。</p>}
                            <div className="grid">
                                {!list.length && (
                                    <p>
                                        {data.devices.length
                                            ? "没有匹配设备，请调整筛选或搜索条件。"
                                            : "未发现设备，请检查 USB 调试授权或连接远程设备。"}
                                    </p>
                                )}
                                {list.map(d => (
                                    <Device
                                        key={
                                            d.remote
                                                ? d.id
                                                : d.id + ":" + (d.state === "device" && data.mirror)
                                        }
                                        batch={batch && { ids: batch, select }}
                                        d={d}
                                        data={data}
                                        submit={load}
                                    />
                                ))}
                            </div>
                        </section>
                    )}
                    {page === "客户端" && (
                        <section>
                            <h2>客户端{pending ? ` · ${pending} 待审批` : ""}</h2>
                            {!data.limited && (
                                <details>
                                    <summary>客户端接入信息 · {data.endpoint}</summary>
                                    {wildcard && (
                                        <label>
                                            客户端连接地址
                                            <select
                                                value={host}
                                                onChange={e => {
                                                    choose(e.target.value);
                                                    setCopy("");
                                                }}
                                            >
                                                {hosts.map(h => (
                                                    <option key={h}>{h}</option>
                                                ))}
                                            </select>
                                        </label>
                                    )}
                                    {endpoint?.startsWith("127.") && (
                                        <p>
                                            回环地址仅适用于同一网络环境。远程 Docker
                                            请改用客户端可达的内网 IP。
                                        </p>
                                    )}
                                    <label>
                                        <input
                                            type="checkbox"
                                            checked={includePin}
                                            onChange={e => {
                                                pin(e.target.checked);
                                                setCopy("");
                                            }}
                                        />
                                        预先指定服务端指纹（--pin）
                                    </label>
                                    <label>
                                        <input
                                            type="checkbox"
                                            checked={localPackage}
                                            onChange={event => {
                                                local(event.target.checked);
                                                setCopy("");
                                            }}
                                        />
                                        使用当前目录下已验证的本地安装包
                                    </label>
                                    <label>
                                        申请权限组（可选，--group）
                                        <input
                                            value={group}
                                            placeholder="留空为独立客户端"
                                            spellCheck={false}
                                            autoCapitalize="none"
                                            aria-invalid={!args}
                                            onChange={e => {
                                                setGroup(e.target.value);
                                                setCopy("");
                                            }}
                                        />
                                    </label>
                                    <small>--name 仅用于显示。每个新身份都需单独审批。</small>
                                    {args ? (
                                        <code>{args}</code>
                                    ) : (
                                        <p role="alert">
                                            组名须为 1–64 位英文字母、数字或
                                            ._-，首位须为字母或数字。
                                        </p>
                                    )}
                                    <button
                                        disabled={!args}
                                        onClick={async () => {
                                            try {
                                                await navigator.clipboard.writeText(args);
                                                setCopy("已复制");
                                            } catch {
                                                setCopy("请手动复制上方命令");
                                            }
                                        }}
                                    >
                                        {copy || "复制启动命令"}
                                    </button>
                                    <p>
                                        默认首次连接自动记住服务端指纹，不弹确认框。首次连接不可信时请预先指定指纹。批准前核对客户端指纹，授权范围包括该环境的所有
                                        Shell 用户。
                                    </p>
                                </details>
                            )}
                            <Clients data={data} submit={load} />
                        </section>
                    )}
                    {page === "活动记录" && (
                        <section>
                            <h2>活动记录</h2>
                            <p>本次服务运行期间最近的 100 条设备活动</p>
                            {!data.activity.length ? (
                                <p>暂无记录</p>
                            ) : (
                                <article>
                                    {data.activity.map((a, i) => {
                                        const d = data.devices.find(d => d.id === a.device);
                                        return (
                                            <div className="event" key={i}>
                                                <time>
                                                    {new Date(a.time).toLocaleTimeString("zh-CN", {
                                                        hour12: false,
                                                    })}
                                                </time>
                                                <strong>
                                                    {d?.alias || d?.model || a.device.slice(0, 8)}
                                                </strong>
                                                <span>{a.message}</span>
                                            </div>
                                        );
                                    })}
                                </article>
                            )}
                        </section>
                    )}
                    {page === "设置" && (
                        <section>
                            <Tools
                                tools={data.tools}
                                limited={!!data.limited}
                                save={config => load({ op: "configure", config })}
                            />
                            {!data.limited && <Network data={data} submit={load} />}
                        </section>
                    )}
                </div>
            )}
        </main>
    );
}
