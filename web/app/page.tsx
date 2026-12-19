"use client";
import { useEffect, useRef, useState } from "react";
import type { Action, ClientView, Dashboard, DeviceView } from "../../shared/admin";
import Mirror from "./Mirror";

const labels = {
    device: "在线",
    fastboot: "Fastboot",
    offline: "离线",
    unauthorized: "等待手机授权",
    checking: "核验中",
    conflict: "序列号冲突",
    changed: "身份不符",
};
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
                const used = data.clients.some(c => c.id !== client.id && c.devices.includes(d.id));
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
                            {d.model} {d.serial}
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
function Device({
    d,
    owner,
    mirror,
    submit,
}: {
    d: DeviceView;
    owner?: ClientView;
    mirror: boolean;
    submit: Submit;
}) {
    const [preview, setPreview] = useState(false);
    const ref = useRef<HTMLElement>(null);
    const online = d.state === "device";
    return (
        <article className="phone" ref={ref}>
            <div className="row">
                <strong>{d.model || "Android"}</strong>
                <span className={online ? "tag ok" : "tag"}>{labels[d.state]}</span>
            </div>
            <small>
                {d.remote ? "远程 ADB" : "USB"} · {d.serial} · {d.id.slice(0, 8)}
            </small>
            {preview && online && (
                <div className="screen">
                    <Mirror id={d.id} control={d.paused} />
                </div>
            )}
            <p>{d.paused ? "已暂停远程访问" : owner ? `已分配 · ${owner.name}` : "未分配"}</p>
            <div className="actions">
                {mirror && (
                    <button disabled={!online && !preview} onClick={() => setPreview(!preview)}>
                        {preview ? "关闭投屏" : d.paused ? "控制设备" : "只读投屏"}
                    </button>
                )}
                {preview && online && (
                    <button
                        onClick={() =>
                            document.fullscreenElement
                                ? document.exitFullscreen()
                                : ref.current?.requestFullscreen()
                        }
                    >
                        切换全屏
                    </button>
                )}
                <button
                    onClick={() => {
                        if (
                            !d.paused &&
                            !confirm("暂停此设备的远程通道？手机内已运行的测试不会自动停止。")
                        )
                            return;
                        void submit({ op: "pause", device: d.id, paused: !d.paused });
                    }}
                >
                    {d.paused ? "释放并恢复" : mirror ? "人工接管" : "暂停通道"}
                </button>
                {d.remote && !owner && (
                    <button onClick={() => submit({ op: "forget", device: d.id })}>移除登记</button>
                )}
            </div>
        </article>
    );
}
export default function Home() {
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
                signal: AbortSignal.timeout(5000),
            });
            if (current !== rev.current) return false;
            if (!response.ok) {
                const message = await response.text();
                if (action && response.status === 400) {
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
    return (
        <main>
            <header className="row">
                <h1>Staff Device</h1>
                <span className="tag">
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
                <>
                    <details>
                        <summary>客户端接入信息 · {data.endpoint}</summary>
                        <code>
                            --server {data.endpoint} --pin {data.pin}
                        </code>
                        <small>
                            共享客户端所在环境 Shell 的人都能使用手机。只批准已核对指纹的独立环境。
                        </small>
                    </details>
                    <div className="columns">
                        <section>
                            <h2>设备 · {data.devices.length}</h2>
                            <form
                                className="actions"
                                onSubmit={async e => {
                                    e.preventDefault();
                                    if (await load({ op: "add", address: address.trim() }))
                                        edit("");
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
                            {!data.mirror && <p>未配置 scrcpy-server，投屏不可用。</p>}
                            <div className="grid">
                                {!data.devices.length && (
                                    <p>
                                        未发现设备。请连接 USB 并在手机上允许调试，或添加远程地址。
                                    </p>
                                )}
                                {data.devices.map(d => (
                                    <Device
                                        key={d.id}
                                        d={d}
                                        owner={data.clients.find(c => c.devices.includes(d.id))}
                                        mirror={data.mirror}
                                        submit={load}
                                    />
                                ))}
                            </div>
                        </section>
                        <aside>
                            <h2>客户端{pending ? ` · ${pending} 待审批` : ""}</h2>
                            {!data.clients.length && <p>暂无接入申请</p>}
                            {data.clients.map(c => (
                                <Client
                                    key={c.id + c.devices.join() + ":" + c.fastboot.join()}
                                    data={data}
                                    client={c}
                                    submit={load}
                                />
                            ))}
                        </aside>
                    </div>
                </>
            )}
        </main>
    );
}
