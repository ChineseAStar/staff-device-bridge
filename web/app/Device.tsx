import { useState, type ReactNode } from "react";
import {
    labels,
    usbReturnLabels,
    type Action,
    type ClientView,
    type Dashboard,
    type DeviceView,
    type ScreenChange,
} from "../../shared/admin";
import { describe, duration, ScreenTimeout } from "./ScreenTimeout";
import { UsbNotice, usesUsb, choices, useAssignment, selectDevice, ModeSelect } from "./Clients";
import Terminal from "./Terminal";
import Mirror from "./Mirror";
import { KeepAlive } from "./KeepAlive";
import { readinessLabels, usbStatusLabels } from "../../shared/checks";
import { Compatibility, Identity, Extensions } from "./Compatibility";

type Submit = (action: Action) => Promise<boolean>;
type Props = { d: DeviceView; data: Dashboard; submit: Submit };
function Profile({ d, submit }: { d: DeviceView; submit: Submit }) {
    const [alias, name] = useState(d.alias ?? "");
    const [note, describe] = useState(d.note ?? "");
    const [saved, setSaved] = useState(false);
    return (
        <form
            onSubmit={async e => {
                e.preventDefault();
                setSaved(await submit({ op: "profile", device: d.id, alias, note }));
            }}
        >
            <label>
                设备名称
                <input
                    placeholder={d.model || "名称"}
                    maxLength={40}
                    value={alias}
                    onChange={e => {
                        name(e.target.value);
                        setSaved(false);
                    }}
                />
            </label>
            <label>
                备注
                <textarea
                    maxLength={200}
                    rows={2}
                    placeholder="用途、位置等"
                    value={note}
                    onChange={e => {
                        describe(e.target.value);
                        setSaved(false);
                    }}
                />
            </label>
            <div className="actions">
                <button>保存信息</button>
                {saved && <small role="status">已保存</small>}
            </div>
        </form>
    );
}
function instance(client: ClientView) {
    const group = client.group ? ` · 组 ${client.group}` : "";
    const mode = client.usbDevices ? " · 混合接入" : client.usb ? " · USB 独占" : "";
    return `${client.name} · ${client.id.slice(0, 8)}${group}${mode}`;
}
function Independent({
    d,
    data,
    submit,
    client,
    children,
}: Props & { client: ClientView; children?: ReactNode }) {
    const assigned = client.devices.includes(d.id);
    const hadBoot = client.fastboot.includes(d.id);
    const { selection, change, save, conflict } = useAssignment(client, submit);
    if (conflict) return conflict;
    const usb = !!selection.usb || usesUsb(selection, d.id);
    const boot = selection.fastboot.includes(d.id);
    const options = choices(data, d, d.id, client);
    if (client.usb && options.restriction) return <p>{options.restriction}</p>;
    const mode = usb ? "usb" : "shared";
    const authorize = usb ? "允许 USB 独占" : "授权此设备";
    function assign(remove: boolean) {
        const next = selectDevice(selection, d.id, remove ? "none" : mode, boot);
        if (remove) {
            const question = next.devices.length
                ? "移除此手机的访问权？"
                : "移除最后一台手机？仅清空设备，保留客户端身份。";
            if (!confirm(question)) return;
        }
        return save(next);
    }
    return (
        <>
            {client.usbDevices ? (
                <ModeSelect
                    name="此设备接入方式"
                    mode={mode}
                    options={options}
                    change={value => change(selectDevice(selection, d.id, value, boot))}
                />
            ) : (
                !client.usb && <div>ADB · 已含设备操作权限</div>
            )}
            {(options.boot || boot || hadBoot) && (
                <label>
                    <input
                        type="checkbox"
                        checked={boot}
                        onChange={e =>
                            change(selectDevice(selection, d.id, mode, e.target.checked))
                        }
                    />
                    另允许 Fastboot 查询和标准重启
                </label>
            )}
            <div className="actions">
                <button
                    disabled={
                        !options[mode] ||
                        (boot && !hadBoot && !options.boot) ||
                        (!client.online && boot === hadBoot)
                    }
                    onClick={() => assign(false)}
                >
                    {assigned ? "更新权限" : authorize}
                </button>
                {assigned && <button onClick={() => assign(true)}>移除设备</button>}
            </div>
            {!usb && children}
        </>
    );
}
function Permissions({
    d,
    data,
    submit,
    occupants,
    usbBusy,
}: Props & { occupants: ClientView[]; usbBusy: boolean }) {
    const owner = occupants.find(c => c.devices.includes(d.id));
    const [id, choose] = useState(owner?.id ?? "");
    const locked = !!data.limited && !!owner;
    const client = locked ? owner : data.clients.find(c => c.id === id);
    const assigned = client && occupants.includes(client);
    const here = client && client.devices.includes(d.id);
    const extensions = !data.limited &&
        !usbBusy &&
        here &&
        client.online &&
        client.approved &&
        client.leaseRevision &&
        !usesUsb(client, d.id) && (
            <Extensions key={client.leaseRevision} d={d} owner={client} submit={submit} />
        );
    function exclusive(target: ClientView, release = false) {
        const { leaseRevision } = target;
        if (!leaseRevision) return;
        if (
            release ||
            confirm(
                `让 ${instance(target)} 临时独占这台手机？所有入口的其他实例将暂停访问，不会撤销授权。`,
            )
        )
            void submit({
                op: "exclusive",
                device: d.id,
                client: release ? null : target.id,
                leaseRevision,
            });
    }
    function revokeMember(target: ClientView) {
        if (
            confirm(
                `撤销 ${instance(target)} 的全部设备权限？仅移除此成员，不影响组权限和其他成员。`,
            )
        )
            void submit({ op: "revoke", client: target.id });
    }
    return (
        <section className="access">
            <strong>访问权限</strong>
            {!data.limited && (
                <>
                    <small>普通授权默认共享。入组审批在「客户端」，组权限修改在「权限组」。</small>
                    {data.groups
                        .filter(g => g.devices.includes(d.id))
                        .map(g => (
                            <small key={g.name}>
                                已分配组 · {g.name}
                                {g.fastboot.includes(d.id) && " · Fastboot"}
                            </small>
                        ))}
                    {occupants.map(c => (
                        <div className="event" key={c.id}>
                            <small>
                                {instance(c)} · {c.online ? "在线" : "离线"}
                                {c.usbDevices &&
                                    c.devices.includes(d.id) &&
                                    (usesUsb(c, d.id) ? " · USB 独占" : " · 普通共享")}
                                {c.saved && " · 已保存"}
                                {!c.devices.includes(d.id) && " · 其他入口"}
                                {c.fastboot.includes(d.id) && " · Fastboot"}
                                {d.exclusive === c.id && " · 独占中"}
                                {d.exclusive && d.exclusive !== c.id && " · 独占期间暂停"}
                            </small>
                            {!usbBusy &&
                                c.leaseRevision &&
                                !c.usb &&
                                !usesUsb(c, d.id) &&
                                (d.exclusive === c.id ? (
                                    <button onClick={() => exclusive(c, true)}>解除独占</button>
                                ) : (
                                    c.online &&
                                    c.approved && (
                                        <button onClick={() => exclusive(c)}>临时独占</button>
                                    )
                                ))}
                        </div>
                    ))}
                </>
            )}
            {!data.clients.length ? (
                <p>暂无客户端申请。启动 Client 后可在这里分配设备。</p>
            ) : (
                <label>
                    客户端
                    <select
                        value={client?.id ?? ""}
                        disabled={locked}
                        onChange={e => choose(e.target.value)}
                    >
                        <option value="">选择客户端</option>
                        {data.clients.map(c => (
                            <option
                                key={c.id}
                                value={c.id}
                                disabled={
                                    (d.remote && c.usb) || (!c.online && !occupants.includes(c))
                                }
                            >
                                {data.limited ? c.name : instance(c)}
                                {occupants.includes(c) && " · 已分配"}
                                {!c.online && " · 已断开"}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            {client && (
                <>
                    <small>{client.address} · 请核对 SHA256</small>
                    <code>{client.id}</code>
                    {(client.usb || client.usbDevices) && <UsbNotice client={client} />}
                    {client.group ? (
                        <>
                            {!data.limited && assigned && client.approved && (
                                <button onClick={() => revokeMember(client)}>撤销此成员权限</button>
                            )}
                            {extensions}
                        </>
                    ) : assigned && !here ? (
                        <p>同一手机已通过其他入口分配，请在原入口管理授权。</p>
                    ) : (
                        <Independent
                            key={JSON.stringify([client.id, client.online])}
                            d={d}
                            data={data}
                            submit={submit}
                            client={client}
                        >
                            {extensions}
                        </Independent>
                    )}
                </>
            )}
        </section>
    );
}
// A busy remote entry can still look online. Only the actual USB ADB entry may opt in.
export function webTarget(d: DeviceView, limited = false) {
    if (d.state === "device" && !d.usbBusy && d.hostWeb)
        return { device: d.id, hostWeb: d.hostWeb };
    if (!limited && !d.remote && d.state === "usb" && d.usbMode === "adb" && d.usbWeb)
        return { device: d.id, usbWeb: d.usbWeb };
}

type Selection = { ids: Set<string>; select: (ids: Set<string>) => void };
export default function Device({ d, data, submit, batch }: Props & { batch?: Selection }) {
    // The same phone may be assigned through a different USB or remote entry.
    const occupants = data.clients.filter(
        c => d.occupants?.includes(c.id) ?? c.devices.includes(d.id),
    );
    const assigned = !!d.allocated || occupants.length > 0;
    const exclusive = data.clients.find(c => c.id === d.exclusive);
    const [view, setView] = useState<"view" | "control">();
    const [openedFor, remember] = useState<string>();
    const [expanded, expand] = useState(false);
    const [editing, edit] = useState(false);
    const [changing, setChanging] = useState(false);
    const [sleepFor, toggleSleep] = useState<string>();
    const target = webTarget(d, data.limited);
    const generation = target?.hostWeb ?? target?.usbWeb;
    const sleep = !!sleepFor && sleepFor === generation;
    async function screen(change: ScreenChange) {
        if (!target || !confirm(`${describe(change)}。将修改手机系统设置，是否继续？`)) return;
        setChanging(true);
        try {
            const backup =
                change.action === "restore"
                    ? d.screen?.stayBackup
                    : change.action === "timeout" && change.timeoutMs === null
                      ? d.screen?.timeoutBackup
                      : undefined;
            await submit({ op: "screen", ...target, ...change, backup });
        } finally {
            setChanging(false);
        }
    }
    const usbBusy = !!d.usbBusy || d.state === "usb";
    const canMirror = data.mirror && !!target;
    const control = view === "control";
    const busy = d.controlled && !control;
    let access = assigned ? "已分配" : "未分配";
    if (occupants.length === 1) access += ` · ${occupants[0].name}`;
    if (occupants.length > 1) access = `共享 · ${occupants.length} 个实例`;
    if (usbBusy && exclusive && (usesUsb(exclusive, d.id) || !exclusive.devices.includes(d.id)))
        access = `USB 独占 · ${exclusive.name} · ${exclusive.id.slice(0, 8)}`;
    function open(mode?: "view" | "control") {
        remember(mode && generation);
        setView(mode);
        if (!mode) expand(false);
    }
    // Losing the transport must still close the mirror without discarding remote edits.
    if (view && (!canMirror || openedFor !== generation)) open();
    if (sleepFor && (!sleep || data.limited || control)) toggleSleep(undefined);
    return (
        <article className={"phone" + (expanded ? " expanded" : "")}>
            <div className="row">
                <strong>{d.alias || d.model || "Android"}</strong>
                <span className={target ? "tag ok" : "tag"}>
                    {labels[d.state]}
                    {d.usbMode && (d.usbMode === "adb" ? " · ADB" : " · Fastboot")}
                </span>
            </div>
            <small>
                {d.alias && d.model ? d.model + " · " : ""}
                {d.remote ? "远程 ADB" : "USB"} · {d.serial} · {d.id.slice(0, 8)}
            </small>
            {batch && d.remote && !usbBusy && !data.limited && !expanded && (
                <label>
                    <input
                        type="checkbox"
                        aria-label={`选择远程设备 ${d.serial}`}
                        checked={batch.ids.has(d.id)}
                        onChange={e => {
                            const ids = new Set(batch.ids);
                            if (e.target.checked) ids.add(d.id);
                            else ids.delete(d.id);
                            batch.select(ids);
                        }}
                    />
                    加入批量保活设置
                </label>
            )}
            {!expanded && (
                <div className="meta">
                    {d.android && <span>Android {d.android}</span>}
                    {d.battery !== undefined && <span>电量 {d.battery}%</span>}
                    {d.screen?.awake !== undefined && (
                        <span>{d.screen.awake ? "亮屏" : "熄屏"}</span>
                    )}
                    {d.screen?.locked !== undefined && (
                        <span>{d.screen.locked ? "锁屏中" : "未锁屏"}</span>
                    )}
                    {d.screen?.staying !== undefined && (
                        <span>
                            {d.screen.staying
                                ? "充电常亮中"
                                : d.screen.managed
                                  ? "已设常亮"
                                  : "未常亮"}
                        </span>
                    )}
                    {d.screen?.timeoutMs !== undefined && (
                        <span>休眠：{duration(d.screen.timeoutMs)}</span>
                    )}
                    <span>{access}</span>
                    {exclusive && !usbBusy && <span>临时独占 · {exclusive.name}</span>}
                    {d.paused && <span>已暂停远程访问</span>}
                    {d.state === "device" && d.detachedSibling && (
                        <span>本机 ADB 仍有旧分离记录，仅使用已核验的在线连接</span>
                    )}
                    {d.usbReturn && <span>{usbReturnLabels[d.usbReturn]}</span>}
                    {d.usbMode && (d.usbStatus || !target) && (
                        <span>
                            {d.usbStatus ? usbStatusLabels[d.usbStatus] : "等待容器确认挂载"}
                        </span>
                    )}
                    {usbBusy && !data.limited && (
                        <span>{target ? "管理页可操作" : "当前入口暂不可操作"}</span>
                    )}
                    {!usbBusy && d.readiness && <span>{readinessLabels[d.readiness]}</span>}
                    {d.bootSerial && d.serial !== d.bootSerial && (
                        <span>当前序列号：{d.bootSerial}</span>
                    )}
                    {occupants.some(c => c.fastboot.includes(d.id)) && <span>已授权 Fastboot</span>}
                </div>
            )}
            {!expanded && d.note && <p>{d.note}</p>}
            <div className="actions">
                {canMirror && view !== "view" && (
                    <button onClick={() => open("view")}>
                        {control ? "切回只读" : "只读投屏"}
                    </button>
                )}
                {canMirror && !control && (
                    <button className="primary" disabled={busy} onClick={() => open("control")}>
                        {busy ? "其他页面控制中" : "控制设备"}
                    </button>
                )}
                {view && (
                    <>
                        <button onClick={() => expand(!expanded)}>
                            {expanded ? "退出放大" : "放大"}
                        </button>
                        <button onClick={() => open()}>{control ? "结束控制" : "关闭投屏"}</button>
                    </>
                )}
                {!expanded && (
                    <button aria-expanded={editing} onClick={() => edit(!editing)}>
                        {editing ? "收起管理" : "管理"}
                    </button>
                )}
            </div>
            {target && !expanded && !data.limited && (
                <div className="actions">
                    {!control && (
                        <>
                            <button
                                disabled={busy || changing}
                                onClick={() =>
                                    screen({ action: d.screen?.managed ? "restore" : "stay" })
                                }
                            >
                                {d.screen?.managed ? "恢复原常亮设置" : "充电常亮"}
                            </button>
                            <button
                                aria-expanded={sleep}
                                onClick={() => toggleSleep(sleep ? undefined : generation)}
                            >
                                自动休眠
                            </button>
                        </>
                    )}
                    <Terminal key={generation} d={d} usbWeb={target.usbWeb} />
                </div>
            )}
            {sleep && target && !expanded && !control && !data.limited && (
                <ScreenTimeout
                    busy={!!busy || changing}
                    managed={!!d.screen?.timeoutManaged}
                    apply={screen}
                />
            )}
            {view && (
                <div className="screen">
                    <div className="mode">
                        {control
                            ? "控制模式 · 点击、滑动或长按画面"
                            : "只读模式 · 不会发送触摸操作"}
                    </div>
                    <Mirror
                        key={view}
                        id={d.id}
                        control={control}
                        usbWeb={target?.usbWeb}
                        hostWeb={target?.hostWeb}
                    />
                </div>
            )}
            {editing && !expanded && (
                <div className="manage">
                    <Profile d={d} submit={submit} />
                    {!data.limited && !usbBusy && (
                        <>
                            {d.remote && <KeepAlive d={d} submit={submit} />}
                            <Compatibility d={d} submit={submit} />
                            {!d.remote && (
                                <Identity
                                    key={JSON.stringify(d.modes)}
                                    d={d}
                                    submit={submit}
                                    assigned={assigned}
                                />
                            )}
                        </>
                    )}
                    {data.limited && assigned && !occupants.some(c => c.devices.includes(d.id)) ? (
                        <p>同一手机已通过其他入口分配，请在原入口管理授权。</p>
                    ) : (
                        <Permissions
                            d={d}
                            data={data}
                            occupants={occupants}
                            usbBusy={usbBusy}
                            submit={submit}
                        />
                    )}
                    <div className="actions">
                        <button
                            onClick={() => {
                                if (
                                    !d.paused &&
                                    !confirm(
                                        "暂停此手机所有入口的远程访问？手机内已运行的测试不会自动停止。",
                                    )
                                )
                                    return;
                                void submit({ op: "pause", device: d.id, paused: !d.paused });
                            }}
                        >
                            {d.paused ? "恢复远程访问" : "暂停远程访问"}
                        </button>
                        {d.remote && !assigned && (
                            <button onClick={() => submit({ op: "forget", device: d.id })}>
                                移除登记
                            </button>
                        )}
                    </div>
                </div>
            )}
        </article>
    );
}
