import { useState } from "react";
import { Command, ConnectionOptions, endpointFor, type CommandProps } from "./Commands";
import { clientCommand, validGroup } from "../../shared/client";
import {
    labels,
    type Action,
    type ClientView,
    type Dashboard,
    type DeviceView,
    type Grant,
    type GroupView,
} from "../../shared/admin";

type Props = {
    data: Dashboard;
    submit: (action: Action) => Promise<boolean>;
};

function Identity({ client }: { client: ClientView }) {
    let status = client.approved ? "已授权" : "申请接入";
    if (client.saved) status = "离线 · 已保存";
    else if (!client.online) status = "离线 · 断线保留";
    else if (client.approved && client.group) status = "在线 · 已授权";
    return (
        <>
            <div className="row">
                <strong>{client.name}</strong>
                <span className="tag">{status}</span>
            </div>
            <small>
                {!client.usb && !client.usbDevices && "ADB 序列号共享 · "}
                {client.persistent ? "持久身份" : "临时身份"} · 来源 {client.address || "未记录"}
            </small>
            <small>核对客户端 SHA256</small>
            <code>{client.id}</code>
        </>
    );
}

export function UsbNotice({ client }: { client: ClientView }) {
    const mode = client.usbDevices ? "混合接入" : "USB 独占";
    return (
        <>
            <strong>{client.approved ? `${mode}客户端` : `申请 ${mode}`}</strong>
            <p>
                {client.usbDevices && "逐台选择接入方式。切回共享后需等待 USB 归还确认。"}
                USB 独占仅限本机设备，会暂停该机的共享和扫码投屏。首次连接需在手机上允许调试。容器
                ADB
                就绪后，管理员可通过网页投屏、控制设备、使用终端和设置屏幕，操作可能影响客户端。独占会交出完整
                ADB 接口，不限制 ADB 服务或进入引导模式的命令。Fastboot 需单独授权。
            </p>
        </>
    );
}

export function usesUsb(client: ClientView, id: string) {
    return client.usbDevices?.includes(id) ?? (!!client.usb && client.devices.includes(id));
}

function usbRestriction(d: DeviceView, data: Dashboard) {
    if (d.remote) return "USB 独占不支持远程设备";
    if (!data.usbEnabled) return "Server 未启用 USB 导出";
    if (data.clients.some(c => usesUsb(c, d.id) || (c.usb && d.occupants?.includes(c.id))))
        return "已分配给其他 USB 独占客户端";
    // A retained Android return warning doesn't invalidate a verified Fastboot path.
    if (d.usbBusy || d.state === "usb" || (d.usbReturn && d.state !== "fastboot"))
        return "请等待 USB 归还确认";
    if (d.exclusive) return "请先解除临时独占";
}

function Revoke({ client, submit }: Pick<Props, "submit"> & { client: ClientView }) {
    let label = client.approved ? "撤权" : "拒绝";
    let question = `撤销 ${client.name} 的全部授权？`;
    if (client.approved && client.usb) {
        label = "撤销身份";
        question = `撤销 ${client.name} 的 USB 独占身份和全部设备授权？再次接入需重新审批。`;
    }
    if (client.approved && client.group) {
        label = "移除成员";
        question = `从权限组 ${client.group} 移除 ${client.name} 并撤销其授权？不影响其他成员。`;
    }
    return (
        <button
            onClick={() => {
                if (client.approved && !confirm(`${question}\nSHA256: ${client.id}`)) return;
                void submit({ op: "revoke", client: client.id });
            }}
        >
            {label}
        </button>
    );
}

type Selection = Grant & { usbDevices?: string[] };
type Mode = "shared" | "usb" | "none";

function toggle(ids: string[], id: string, checked: boolean) {
    if (ids.includes(id) === checked) return ids;
    return checked ? [...ids, id] : ids.filter(key => key !== id);
}

// Edit only the selected entry. Other grants may not be in the live inventory.
export function selectDevice(grant: Selection, id: string, mode: Mode, boot: boolean): Selection {
    const next: Selection = {
        devices: toggle(grant.devices, id, mode !== "none"),
        fastboot: toggle(grant.fastboot, id, mode !== "none" && boot),
    };
    if (grant.usbDevices) next.usbDevices = toggle(grant.usbDevices, id, mode === "usb");
    return next;
}

export function assignAction(
    client: ClientView,
    { devices, fastboot, usbDevices }: Selection,
): Action {
    const mode =
        client.usbDevices !== undefined
            ? { usbDevices: usbDevices ?? client.usbDevices }
            : client.usb
              ? { usb: true }
              : {};
    return {
        op: "assign",
        client: client.id,
        revision: client.revision,
        devices,
        fastboot,
        ...mode,
    };
}

// Both editors replace the whole grant. Never rebase an edit onto a newer poll,
// even if this particular device still has the same permissions.
export function useAssignment(client: ClientView, submit: Props["submit"]) {
    const [draft, edit] = useState<ClientView>();
    const selection = draft ?? client;
    const conflict = !client.group &&
        (!client.revision || selection.revision !== client.revision) && (
            <>
                <p role="alert">客户端分配已变化或版本缺失，请重新核对后编辑。</p>
                {client.revision && <button onClick={() => edit(undefined)}>重新载入分配</button>}
            </>
        );
    function change(next: Selection) {
        edit({ ...selection, ...next });
    }
    async function save(next: Selection = selection) {
        if (!conflict && (await submit(assignAction(selection, next)))) edit(undefined);
    }
    return { draft, selection, change, save, conflict };
}

export function choices(
    data: Dashboard,
    d: DeviceView | undefined,
    id: string,
    client?: ClientView,
) {
    const assigned = !!client?.devices.includes(id);
    const usb = !!client && usesUsb(client, id);
    const online = d?.state === "device" || d?.state === "fastboot";
    const editable = !client || client.online;
    const restriction = !usb && d && (client?.usb || client?.usbDevices) && usbRestriction(d, data);
    const available = editable && (online || (usb && d?.state === "usb"));
    return {
        shared: (assigned && !usb) || available,
        usb: usb || (available && !restriction),
        restriction,
        boot: available && data.fastbootEnabled && !d?.remote,
    };
}

export function ModeSelect({
    name,
    mode,
    options,
    change,
    removable,
}: {
    name: string;
    mode: Mode;
    options: ReturnType<typeof choices>;
    change: (value: Mode) => void;
    removable?: boolean;
}) {
    return (
        <>
            <label>
                {name}
                <select value={mode} onChange={e => change(e.target.value as Mode)}>
                    {removable && <option value="none">未授权</option>}
                    <option value="shared" disabled={!options.shared}>
                        普通共享
                    </option>
                    <option value="usb" disabled={!options.usb}>
                        USB 独占
                    </option>
                </select>
            </label>
            {options.restriction && <small>{options.restriction}</small>}
        </>
    );
}

function Permissions({
    data,
    grant,
    client,
    draft,
    change,
}: {
    data: Dashboard;
    grant: Grant;
    client?: ClientView;
    draft?: Selection;
    change?: (selection: Selection) => void;
}) {
    const selection: Selection = draft ?? client ?? grant;
    const { devices, fastboot, usbDevices } = selection;
    const known = new Map(data.devices.map(d => [d.id, d]));
    // A persistent grant can outlive the device inventory, including after a server restart.
    const ids =
        change && (!client || client.online)
            ? [...new Set([...known.keys(), ...grant.devices, ...devices])]
            : grant.devices;
    if (!ids.length) return <p>暂无设备。</p>;
    return ids.map(id => {
        const d = known.get(id);
        const name = d ? `${d.alias || d.model} ${d.serial} · ${labels[d.state]}` : `${id} · 离线`;
        const checked = devices.includes(id);
        const boot = fastboot.includes(id);
        const mode = client?.usb || usbDevices?.includes(id) ? "usb" : "shared";
        if (!change)
            return (
                <p key={id}>
                    {name} · ADB · Fastboot {boot ? "仅查询和标准重启" : "未授权"}
                </p>
            );
        const options = choices(data, d, id, client);
        const available = client?.usb ? options.usb : options.shared;
        const original = grant.devices.includes(id);
        return (
            <div key={id}>
                {usbDevices ? (
                    <ModeSelect
                        name={name}
                        mode={checked ? mode : "none"}
                        removable
                        options={options}
                        change={value => change(selectDevice(selection, id, value, boot))}
                    />
                ) : (
                    <label>
                        <input
                            type="checkbox"
                            checked={checked}
                            disabled={!checked && !original && !available}
                            onChange={e =>
                                change(
                                    selectDevice(
                                        selection,
                                        id,
                                        e.target.checked ? mode : "none",
                                        boot,
                                    ),
                                )
                            }
                        />
                        {name}
                        {client?.usb && options.restriction && ` · ${options.restriction}`}
                    </label>
                )}
                {checked && (options.boot || boot || grant.fastboot.includes(id)) && (
                    <label>
                        <input
                            type="checkbox"
                            checked={boot}
                            onChange={e =>
                                change(selectDevice(selection, id, mode, e.target.checked))
                            }
                        />
                        另允许 Fastboot 查询和标准重启
                    </label>
                )}
            </div>
        );
    });
}

function members(data: Dashboard, name: string) {
    return data.clients.filter(c => c.approved && c.group === name);
}

function Client({ client, data, submit }: Props & { client: ClientView }) {
    const { draft, selection, change, save, conflict } = useAssignment(client, submit);
    const group = data.groups.find(g => g.name === client.group);
    const existing = group ? members(data, group.name) : [];
    if (conflict)
        return (
            <article className="client">
                <Identity client={client} />
                {conflict}
                <Revoke client={client} submit={submit} />
            </article>
        );
    const { devices, fastboot } = selection;
    const invalid =
        draft &&
        !client.group &&
        devices.some(id => {
            const d = data.devices.find(d => d.id === id);
            const options = choices(data, d, id, client);
            const usb = client.usb || draft.usbDevices?.includes(id);
            return (
                !(usb ? options.usb : options.shared) ||
                (fastboot.includes(id) && !client.fastboot.includes(id) && !options.boot)
            );
        });
    const clear = client.approved && client.devices.length > 0 && !devices.length;
    let action = client.approved ? "更新分配" : "允许接入";
    if (client.group) action = group ? "批准并加入" : "批准并创建组";
    if (client.usb && !client.approved) action = "允许 USB 独占";
    if (client.usbDevices && !client.approved) action = "允许混合接入";
    if (!client.online) action = "缩减权限";
    if (clear) action = "清空设备";
    function approve() {
        const id = client.id;
        if (clear && !confirm(`清空 ${client.name} 的全部设备？保留客户端身份。`)) return;
        if (!client.group) return save();
        if (group)
            return submit({ op: "join", client: id, group: group.name, revision: group.revision });
        return submit({
            op: "join",
            client: id,
            group: client.group,
            revision: null,
            devices,
            fastboot,
        });
    }
    return (
        <article className="client">
            <Identity client={client} />
            {client.usb || client.usbDevices ? (
                <UsbNotice client={client} />
            ) : (
                <strong>{client.group ? `申请组 · ${client.group}` : "独立客户端"}</strong>
            )}
            {group ? (
                <>
                    <p>已有 {existing.length} 名成员</p>
                    {existing.map(member => (
                        <small key={member.id}>
                            {member.name} · {member.id.slice(0, 8)} ·{" "}
                            {member.online ? "在线" : "离线"}
                        </small>
                    ))}
                    <p>批准后将继承以下组权限：</p>
                    <Permissions data={data} grant={group} />
                </>
            ) : (
                <>
                    {client.group && <p>新权限组，请为全组选择设备。</p>}
                    <Permissions
                        data={data}
                        grant={client}
                        client={client}
                        draft={draft}
                        change={change}
                    />
                </>
            )}
            {invalid && <small role="alert">设备状态已变化，请重新核对接入方式和权限。</small>}
            <div className="actions">
                {(client.online || client.devices.length > 0) && (
                    <button
                        key={group?.revision}
                        className="primary"
                        disabled={
                            invalid ||
                            (!client.online && !draft) ||
                            (!group && !devices.length && !clear)
                        }
                        onClick={approve}
                    >
                        {action}
                    </button>
                )}
                <Revoke client={client} submit={submit} />
            </div>
        </article>
    );
}

const emptyGrant: Grant = { devices: [], fastboot: [] };

function CreateGroup({ data, submit }: Props) {
    const [name, setName] = useState("");
    const [draft, edit] = useState(emptyGrant);
    const valid = validGroup(name);
    const duplicate = data.groups.some(group => group.name === name);
    return (
        <article className="client">
            <strong>新建权限组</strong>
            <form
                onSubmit={async e => {
                    e.preventDefault();
                    if (!valid || duplicate) return;
                    if (await submit({ op: "createGroup", group: name, ...draft })) {
                        setName("");
                        edit(emptyGrant);
                    }
                }}
            >
                <label>
                    组名（区分大小写）
                    <input
                        required
                        value={name}
                        placeholder="android-test"
                        spellCheck={false}
                        autoCapitalize="none"
                        aria-invalid={!!name && (!valid || duplicate)}
                        onChange={e => setName(e.target.value)}
                    />
                </label>
                <small role={name && !valid ? "alert" : undefined}>
                    1–64 位英文字母、数字或 ._-，首位须为字母或数字。
                </small>
                {duplicate && <p role="alert">权限组已存在，请换一个组名。</p>}
                <p>可先创建空组，或选择最多 32 台设备。</p>
                <Permissions data={data} grant={emptyGrant} draft={draft} change={edit} />
                <button className="primary" disabled={!valid || duplicate}>
                    创建权限组
                </button>
            </form>
        </article>
    );
}

function Group({ group, data, submit, command }: Props & { group: GroupView; command: string }) {
    const [draft, edit] = useState<GroupView>();
    const { name, revision } = group;
    const clients = members(data, name);
    const stale = draft && draft.revision !== revision;
    async function update({ devices, fastboot }: Grant) {
        if (
            !devices.length &&
            !confirm(`清空权限组 ${name} 的全部设备？保留组和成员，所有成员将失去设备访问权限。`)
        )
            return;
        if (await submit({ op: "group", group: name, revision, devices, fastboot }))
            edit(undefined);
    }
    return (
        <article className="client">
            <div className="row">
                <strong>{name}</strong>
                <span className="tag">{clients.length} 名成员</span>
            </div>
            <p>
                {group.devices.length} 台设备 · {group.fastboot.length} 台允许 Fastboot
            </p>
            {command && <Command label="Client 启动命令" key={command} command={command} />}
            {stale ? (
                <>
                    <p role="alert">组成员或权限已变化，请重新核对后编辑。</p>
                    <button onClick={() => edit(undefined)}>重新载入组权限</button>
                </>
            ) : (
                <>
                    <Permissions
                        data={data}
                        grant={group}
                        draft={draft}
                        change={grant => edit({ name, revision, ...grant })}
                    />
                    <div className="actions">
                        <button
                            className="primary"
                            disabled={!draft}
                            onClick={() => draft && update(draft)}
                        >
                            更新全组
                        </button>
                        <button
                            disabled={!group.devices.length}
                            onClick={() => update({ devices: [], fastboot: [] })}
                        >
                            清空设备
                        </button>
                        <button
                            onClick={() => {
                                if (confirm(`删除权限组 ${name} 并撤销全部成员的授权？`))
                                    void submit({ op: "deleteGroup", group: name, revision });
                            }}
                        >
                            删除组
                        </button>
                    </div>
                </>
            )}
            {clients.map(client => (
                <div key={client.id} className="access">
                    <Identity client={client} />
                    <Revoke client={client} submit={submit} />
                </div>
            ))}
        </article>
    );
}

export default function Clients({ data, submit }: Props) {
    const clients = data.clients.filter(c => !c.group || !c.approved);
    return (
        <>
            {!clients.length && (
                <p>
                    暂无接入申请。
                    {data.limited
                        ? "本次只开放指定的测试环境。"
                        : "启动 Staff Device Bridge Client 后，在这里批准设备访问。"}
                </p>
            )}
            <div className="grid">
                {clients.map(c => (
                    <Client
                        key={JSON.stringify([c.id, c.group, c.online])}
                        data={data}
                        client={c}
                        submit={submit}
                    />
                ))}
            </div>
        </>
    );
}

export function Groups({ data, submit, options, change }: Props & CommandProps) {
    const endpoint = endpointFor(data, options.target);
    return (
        <>
            <h2>权限组 · {data.groups.length}</h2>
            <p>设备和 Fastboot 权限同步给全组。新身份仍需在「客户端」页核对指纹并批准入组。</p>
            {!data.limited && data.groups.length > 0 && (
                <ConnectionOptions data={data} options={options} change={change} groupPage />
            )}
            <div className="grid">
                {!data.limited && <CreateGroup data={data} submit={submit} />}
                {data.groups.map(group => (
                    <Group
                        key={group.name}
                        group={group}
                        data={data}
                        submit={submit}
                        command={
                            data.limited
                                ? ""
                                : clientCommand(endpoint, options.local, group.name, options.daemon)
                        }
                    />
                ))}
            </div>
        </>
    );
}
