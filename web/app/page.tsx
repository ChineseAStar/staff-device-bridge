"use client";
import { useEffect, useRef, useState } from "react";
import type { Action, ClientView, Dashboard, DeviceView } from "../../shared/admin";
import { clientCommand } from "../../shared/client";
import Device from "./Device";
import { BatchKeepAlive } from "./KeepAlive";
import Tools from "./Tools";
import Network from "./Network";
import Mobile from "./Mobile";
type Submit = (action: Action) => Promise<boolean>;
function Client({ client, data, submit }: { client: ClientView; data: Dashboard; submit: Submit }) {
    const [selected, set] = useState(client.devices);
    const [fastboot, setFastboot] = useState(client.fastboot);
    const approved = client.devices.length > 0;
    return (
        <article className="client">
            <div className="row">
                <strong>{client.name}</strong>
                <span className="tag">
                    {!client.online ? "断线保留" : approved ? "已授权" : "申请接入"}
                </span>
            </div>
            <small>来自 {client.address} · 核对客户端 SHA256</small>
            <code>{client.id}</code>
            {data.devices.map(d => {
                const used = !!d.occupant && d.occupant !== client.id;
                const checked = selected.includes(d.id);
                const available = d.state === "device" || d.state === "fastboot";
                return (
                    <div key={d.id}>
                        <label>
                            <input
                                type="checkbox"
                                checked={checked}
                                disabled={used || (!client.devices.includes(d.id) && !available)}
                                onChange={e => {
                                    set(
                                        e.target.checked
                                            ? [...selected, d.id]
                                            : selected.filter(i => i !== d.id),
                                    );
                                    if (!e.target.checked)
                                        setFastboot(fastboot.filter(i => i !== d.id));
                                }}
                            />
                            {d.alias || d.model} {d.serial}
                            {used ? " · 已占用" : ""}
                        </label>
                        {data.fastbootEnabled && checked && !d.remote && (
                            <label>
                                <input
                                    type="checkbox"
                                    checked={fastboot.includes(d.id)}
                                    onChange={e =>
                                        setFastboot(
                                            e.target.checked
                                                ? [...fastboot, d.id]
                                                : fastboot.filter(i => i !== d.id),
                                        )
                                    }
                                />
                                另允许 Fastboot 查询和重启
                            </label>
                        )}
                    </div>
                );
            })}
            <div className="actions">
                <button
                    className="primary"
                    disabled={!client.online || !selected.length}
                    onClick={() =>
                        submit({ op: "assign", client: client.id, devices: selected, fastboot })
                    }
                >
                    {approved ? "更新分配" : "允许接入"}
                </button>
                <button
                    onClick={() => {
                        if (!approved || confirm("立即断开此客户端的所有设备？"))
                            void submit({ op: "revoke", client: client.id });
                    }}
                >
                    {approved ? "撤权" : "拒绝"}
                </button>
            </div>
        </article>
    );
}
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
    const [mobile, set] = useState<boolean>();
    useEffect(() => set(location.protocol === "https:"), []);
    if (mobile === undefined) return null;
    return mobile ? <Mobile /> : <Admin />;
}
function Admin() {
    const [page, show] = useState<(typeof pages)[number]>("设备管理");
    const [filter, setFilter] = useState<Filter>("全部");
    const [query, search] = useState("");
    const [batch, select] = useState<Set<string>>();
    const [copy, setCopy] = useState("");
    const [localPackage, local] = useState(false);
    const [includePin, pin] = useState(false);
    const [target, choose] = useState("");
    const [adding, add] = useState(false);
    const [data, set] = useState<Dashboard>();
    const [fault, error] = useState("");
    const [address, edit] = useState("");
    const busy = useRef(false);
    const rev = useRef(0);
    const load: (action?: Action) => Promise<boolean> = async action => {
        if (busy.current) return false;
        const current = ++rev.current;
        busy.current = !!action;
        try {
            const response = await fetch(action ? "/api/action" : "/api/state", {
                method: action ? "POST" : "GET",
                headers: { Authorization: `Bearer ${sessionStorage.getItem("staff.admin")}` },
                body: action && JSON.stringify(action),
                signal: AbortSignal.timeout(
                    action?.op === "check" ? 40000 : action?.op === "configure" ? 30000 : 5000,
                ),
            });
            if (current !== rev.current) return false;
            if (!response.ok) {
                const message = await response.text();
                if (action && (response.status === 400 || response.status === 403)) {
                    alert(message);
                    return false;
                }
                throw Error(message || "管理服务不可用");
            }
            const state = await response.json();
            if (current !== rev.current) return false;
            set(state);
            error("");
            return true;
        } catch (e) {
            if (current === rev.current) error(e instanceof Error ? e.message : "请求失败");
            return false;
        } finally {
            if (current === rev.current) busy.current = false;
        }
    };
    useEffect(() => {
        const key = location.hash.slice(1);
        if (/^[a-f0-9]{64}$/.test(key)) {
            sessionStorage.setItem("staff.admin", key);
            history.replaceState(null, "", "/");
        }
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
    const pending = data?.clients.filter(c => !c.devices.length && c.online).length;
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
    const args = clientCommand(endpoint ?? "", localPackage, includePin ? data?.pin : undefined);
    return (
        <main>
            <header className="row">
                <h1>Staff Device Bridge</h1>
                <span className={data?.adbOnline && !fault ? "tag ok" : "tag"}>
                    {fault
                        ? "管理连接异常"
                        : !data
                          ? "连接中"
                          : data.adbOnline
                            ? "ADB 已连接"
                            : "等待本机 ADB"}
                </span>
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
                                    <code>{args}</code>
                                    <button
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
                            {!data.clients.length && (
                                <p>
                                    暂无接入申请。
                                    {data.limited
                                        ? "本次只开放指定的测试环境。"
                                        : "启动 Staff Device Bridge Client 后，在这里批准设备访问。"}
                                </p>
                            )}
                            <div className="grid">
                                {data.clients.map(c => (
                                    <Client
                                        key={c.id + c.devices.join() + ":" + c.fastboot.join()}
                                        data={data}
                                        client={c}
                                        submit={load}
                                    />
                                ))}
                            </div>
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
