import { useRef, useState } from "react";
import { clientCommand, validGroup } from "../../shared/client";
import {
    labels,
    type Action,
    type ClientView,
    type Dashboard,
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
                {client.persistent ? "持久身份" : "临时身份"} · 来源 {client.address || "未记录"}
            </small>
            <small>核对客户端 SHA256</small>
            <code>{client.id}</code>
        </>
    );
}

function Revoke({ client, submit }: Pick<Props, "submit"> & { client: ClientView }) {
    let label = client.approved ? "撤权" : "拒绝";
    let question = `撤销 ${client.name} 的全部授权？`;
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

function toggle(ids: string[], id: string, checked: boolean) {
    return checked ? [...ids, id] : ids.filter(key => key !== id);
}

function Permissions({
    data,
    grant,
    draft,
    change,
}: {
    data: Dashboard;
    grant: Grant;
    draft?: Grant;
    change?: (selection: Grant) => void;
}) {
    const { devices, fastboot } = draft ?? grant;
    const known = new Map(data.devices.map(d => [d.id, d]));
    // A persistent grant can outlive the device inventory, including after a server restart.
    const ids = change ? [...new Set([...known.keys(), ...grant.devices, ...devices])] : devices;
    if (!ids.length) return <p>暂无设备。</p>;
    return ids.map(id => {
        const d = known.get(id);
        const name = d ? `${d.alias || d.model} ${d.serial} · ${labels[d.state]}` : `${id} · 离线`;
        const checked = devices.includes(id);
        const boot = fastboot.includes(id);
        if (!change)
            return (
                <p key={id}>
                    {name} · ADB · Fastboot {boot ? "允许" : "未授权"}
                </p>
            );
        const available = d?.state === "device" || d?.state === "fastboot";
        const canBoot = data.fastbootEnabled && d && !d.remote;
        return (
            <div key={id}>
                <label>
                    <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && !grant.devices.includes(id) && !available}
                        onChange={e =>
                            change({
                                devices: toggle(devices, id, e.target.checked),
                                fastboot: e.target.checked
                                    ? fastboot
                                    : fastboot.filter(key => key !== id),
                            })
                        }
                    />
                    {name}
                </label>
                {checked && (canBoot || boot) && (
                    <label>
                        <input
                            type="checkbox"
                            checked={boot}
                            onChange={e =>
                                change({
                                    devices,
                                    fastboot: toggle(fastboot, id, e.target.checked),
                                })
                            }
                        />
                        另允许 Fastboot 查询和重启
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
    const [draft, edit] = useState<Grant>();
    const group = data.groups.find(g => g.name === client.group);
    const existing = group ? members(data, group.name) : [];
    const { devices, fastboot } = draft ?? client;
    let action = client.approved ? "更新分配" : "允许接入";
    if (client.group) action = group ? "批准并加入" : "批准并创建组";
    function approve() {
        const id = client.id;
        if (!client.group) return submit({ op: "assign", client: id, devices, fastboot });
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
            <strong>{client.group ? `申请组 · ${client.group}` : "独立客户端"}</strong>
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
                        draft={draft}
                        change={client.saved ? undefined : edit}
                    />
                </>
            )}
            <div className="actions">
                {!client.saved && (
                    <button
                        key={group?.revision}
                        className="primary"
                        disabled={!client.online || (!group && !devices.length)}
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

function GroupCommand({ command }: { command: string }) {
    const field = useRef<HTMLTextAreaElement>(null);
    const [status, setStatus] = useState("");
    async function copy() {
        try {
            await navigator.clipboard.writeText(command);
            setStatus("已复制");
        } catch {
            field.current?.focus();
            field.current?.select();
            setStatus("请手动复制已选中的命令");
        }
    }
    return (
        <>
            <label>
                Client 启动命令
                <textarea
                    ref={field}
                    readOnly
                    rows={3}
                    value={command}
                    onClick={e => e.currentTarget.select()}
                />
            </label>
            <button onClick={copy}>复制启动命令</button>
            {status && <small role="status">{status}</small>}
        </>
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
            {command && <GroupCommand key={command} command={command} />}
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
                        key={JSON.stringify([c.id, c.group, c.approved, c.devices, c.fastboot])}
                        data={data}
                        client={c}
                        submit={submit}
                    />
                ))}
            </div>
        </>
    );
}

export function Groups({ data, submit }: Props) {
    const [target, choose] = useState("");
    const [localPackage, local] = useState(false);
    const { hosts } = data.network;
    const host = hosts.includes(target)
        ? target
        : (hosts.find(h => h !== "127.0.0.1") ?? "127.0.0.1");
    // Use the active listener, not saved network settings awaiting a restart.
    const wildcard = data.endpoint.startsWith("0.0.0.0:");
    const endpoint = wildcard ? data.endpoint.replace("0.0.0.0", host) : data.endpoint;
    return (
        <>
            <h2>权限组 · {data.groups.length}</h2>
            <p>设备和 Fastboot 权限同步给全组。新身份仍需在「客户端」页核对指纹并批准入组。</p>
            {!data.limited && data.groups.length > 0 && (
                <>
                    {wildcard && (
                        <label>
                            客户端连接地址
                            <select value={host} onChange={e => choose(e.target.value)}>
                                {hosts.map(h => (
                                    <option key={h}>{h}</option>
                                ))}
                            </select>
                        </label>
                    )}
                    <label>
                        <input
                            type="checkbox"
                            checked={localPackage}
                            onChange={e => local(e.target.checked)}
                        />
                        使用当前目录下已验证的本地安装包
                    </label>
                    {endpoint.startsWith("127.") && <small>回环地址仅适用于同一网络环境。</small>}
                    <small>设备通道不加密，仅在可信内网使用。</small>
                </>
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
                            data.limited ? "" : clientCommand(endpoint, localPackage, group.name)
                        }
                    />
                ))}
            </div>
        </>
    );
}
