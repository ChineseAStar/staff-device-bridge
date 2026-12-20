import { useState } from "react";
import {
    labels,
    type Action,
    type ClientView,
    type Dashboard,
    type DeviceView,
} from "../../shared/admin";
import Mirror from "./Mirror";
import { KeepAlive } from "./KeepAlive";
import { readinessLabels } from "../../shared/checks";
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
function Permissions({ d, owner, data, submit }: Props & { owner?: ClientView }) {
    const [id, choose] = useState(owner?.id ?? "");
    const [boot, allow] = useState(!!owner?.fastboot.includes(d.id));
    const client = owner ?? data.clients.find(c => c.id === id);
    async function assign(remove: boolean) {
        if (!client) return;
        const devices = client.devices.filter(key => key !== d.id);
        const fastboot = client.fastboot.filter(key => key !== d.id);
        if (remove) {
            if (
                !confirm(
                    devices.length
                        ? "撤销此手机的访问权？"
                        : "这是该客户端的最后一台手机，撤销后将断开客户端。",
                )
            )
                return;
            if (!devices.length) return submit({ op: "revoke", client: client.id });
        } else {
            devices.push(d.id);
            if (boot) fastboot.push(d.id);
        }
        await submit({ op: "assign", client: client.id, devices, fastboot });
    }
    return (
        <section className="access">
            <strong>访问权限</strong>
            {!data.clients.length ? (
                <p>暂无客户端申请。启动 Client 后可在这里分配设备。</p>
            ) : (
                <>
                    <label>
                        客户端
                        <select
                            value={client?.id ?? ""}
                            disabled={!!owner}
                            onChange={e => choose(e.target.value)}
                        >
                            {!owner && <option value="">选择客户端</option>}
                            {data.clients.map(c => (
                                <option key={c.id} value={c.id} disabled={!c.online}>
                                    {c.name}
                                    {c.online ? "" : " · 已断开"}
                                </option>
                            ))}
                        </select>
                    </label>
                    {client && (
                        <>
                            <small>{client.address} · 请核对 SHA256</small>
                            <code>{client.id}</code>
                            <div>ADB · 已含设备操作权限</div>
                            {!d.remote && data.fastbootEnabled && (
                                <label>
                                    <input
                                        type="checkbox"
                                        checked={boot}
                                        onChange={e => allow(e.target.checked)}
                                    />
                                    另允许 Fastboot 查询和重启
                                </label>
                            )}
                            <div className="actions">
                                <button disabled={!client.online} onClick={() => assign(false)}>
                                    {owner ? "更新权限" : "授权此设备"}
                                </button>
                                {owner && <button onClick={() => assign(true)}>撤销权限</button>}
                            </div>
                        </>
                    )}
                </>
            )}
        </section>
    );
}
type Selection = { ids: Set<string>; select: (ids: Set<string>) => void };
export default function Device({ d, data, submit, batch }: Props & { batch?: Selection }) {
    const owner = data.clients.find(c => c.devices.includes(d.id));
    const occupant = owner ?? data.clients.find(c => c.id === d.occupant);
    const props = { d, data, submit, owner, usbAvailable: data.usbAvailable };
    const [view, setView] = useState<"view" | "control">();
    const [expanded, expand] = useState(false);
    const [editing, edit] = useState(false);
    const active = d.state === "device";
    const canMirror = data.mirror && active;
    const control = view === "control";
    const busy = d.controlled && !control;
    const access = d.paused ? "已暂停远程访问" : occupant ? `已分配 · ${occupant.name}` : "未分配";
    function open(mode?: typeof view) {
        if (
            mode === "control" &&
            occupant &&
            !d.paused &&
            !confirm(
                `控制时将断开 ${occupant.name} 的设备通道，不会停止手机内部的测试。结束控制后允许重新接入。`,
            )
        )
            return;
        setView(mode);
        if (!mode) expand(false);
    }
    // Losing the transport must still close the mirror without discarding remote edits.
    if (view && !canMirror) open();
    return (
        <article className={"phone" + (expanded ? " expanded" : "")}>
            <div className="row">
                <strong>{d.alias || d.model || "Android"}</strong>
                <span className={active ? "tag ok" : "tag"}>{labels[d.state]}</span>
            </div>
            <small>
                {d.alias && d.model ? d.model + " · " : ""}
                {d.remote ? "远程 ADB" : "USB"} · {d.serial} · {d.id.slice(0, 8)}
            </small>
            {batch && d.remote && !data.limited && !expanded && (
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
                    <span>{access}</span>
                    {d.readiness && <span>{readinessLabels[d.readiness]}</span>}
                    {d.bootSerial && d.serial !== d.bootSerial && (
                        <span>当前序列号：{d.bootSerial}</span>
                    )}
                    {owner?.fastboot.includes(d.id) && <span>已授权 Fastboot</span>}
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
                        owner={control ? occupant?.id : undefined}
                    />
                </div>
            )}
            {editing && !expanded && (
                <div className="manage">
                    <Profile d={d} submit={submit} />
                    {!data.limited && (
                        <>
                            {d.remote && <KeepAlive d={d} submit={submit} />}
                            <Compatibility d={d} submit={submit} />
                            {!d.remote && <Identity key={JSON.stringify(d.modes)} {...props} />}
                            <Extensions
                                key={`${owner?.id}:${owner?.fastboot.includes(d.id)}:${JSON.stringify(owner?.extensions?.[d.id])}`}
                                {...props}
                            />
                        </>
                    )}
                    {occupant && !owner ? (
                        <p>同一手机已通过其他入口分配，请在原入口管理授权。</p>
                    ) : (
                        <Permissions
                            key={(owner?.id ?? "") + owner?.fastboot.includes(d.id)}
                            d={d}
                            data={data}
                            owner={owner}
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
                        {d.remote && !owner && (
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
