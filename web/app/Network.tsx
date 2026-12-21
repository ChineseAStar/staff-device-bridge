import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import type { Action, Dashboard, Listener } from "../../shared/admin";
import Management from "./Management";
import { BrowserCheck } from "./Mirror";

export default function Network({
    data,
    submit,
}: {
    data: Dashboard;
    submit: (action: Action) => Promise<boolean>;
}) {
    const { network, mobile } = data;
    const [device, choose] = useState("");
    const [control, allow] = useState(false);
    const [saved, mark] = useState(false);
    const listener = (form: HTMLFormElement): Listener => ({
        host: form.hostAddress.value,
        port: Number(form.portNumber.value),
    });
    const hosts = Array.from(new Set([network.host, ...network.hosts, "0.0.0.0"]));
    return (
        <>
            <h2>网络与移动访问</h2>
            <div className="grid">
                <article>
                    <strong>客户端设备通道</strong>
                    <p>
                        当前监听 {data.endpoint}
                        。只向可信测试机开放端口。启动参数或环境变量指定的字段不可修改。
                    </p>
                    <form
                        key={`${network.host}:${network.port}`}
                        onChange={() => mark(false)}
                        onSubmit={async e => {
                            e.preventDefault();
                            mark(
                                await submit({
                                    op: "network",
                                    listener: listener(e.currentTarget),
                                }),
                            );
                        }}
                    >
                        <label>
                            设备通道 IPv4
                            <select
                                name="hostAddress"
                                disabled={network.hostLocked}
                                defaultValue={network.host}
                            >
                                {hosts.map(host => (
                                    <option key={host} value={host}>
                                        {host === "0.0.0.0" ? "0.0.0.0 · 所有 IPv4 网卡" : host}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <small>
                            管理页与设备通道共用监听地址。选择所有网卡会同时开放两项服务，包括公网和虚拟网卡，请用防火墙限制来源。
                        </small>
                        <label>
                            设备通道端口
                            <input
                                type="number"
                                name="portNumber"
                                min={1024}
                                max={65535}
                                required
                                defaultValue={network.port}
                                disabled={network.portLocked}
                            />
                        </label>
                        <button disabled={network.hostLocked && network.portLocked}>
                            保存网络设置
                        </button>
                    </form>
                    {(saved || `${network.host}:${network.port}` !== data.endpoint) && (
                        <p role="status">
                            已保存。重启 Server 生效，之后请重新复制客户端命令并审批。
                        </p>
                    )}
                    <BrowserCheck />
                </article>
                <Management data={data} submit={submit} />
                <article>
                    <strong>手机与平板 · HTTPS</strong>
                    {!mobile ? (
                        <form
                            onSubmit={e => {
                                e.preventDefault();
                                void submit({ op: "mobile", listener: listener(e.currentTarget) });
                            }}
                        >
                            <p>
                                只在可信内网手动开启。仅开放配对后的单台设备投屏，不开放管理页。重启后自动关闭。
                            </p>
                            <label>
                                移动访问 IPv4
                                <select name="hostAddress">
                                    {network.hosts.map(host => (
                                        <option key={host}>{host}</option>
                                    ))}
                                </select>
                            </label>
                            <label>
                                HTTPS 端口
                                <input
                                    name="portNumber"
                                    type="number"
                                    min={1024}
                                    max={65535}
                                    required
                                    defaultValue={9529}
                                />
                            </label>
                            <button>开启移动访问</button>
                        </form>
                    ) : (
                        <>
                            <p>
                                {mobile.origin}
                                {mobile.origin.includes("//127.") ? " · 仅本机" : ""}
                            </p>
                            <button onClick={() => void submit({ op: "mobile", listener: null })}>
                                关闭并撤销全部配对
                            </button>
                            <details>
                                <summary>HTTPS 证书 · SHA256</summary>
                                <code>{mobile.fingerprint}</code>
                                {mobile.publicCert && (
                                    <a
                                        download="staff-device.crt"
                                        href={`data:application/x-pem-file,${encodeURIComponent(mobile.publicCert)}`}
                                    >
                                        下载本机公钥证书
                                    </a>
                                )}
                            </details>
                            <p>
                                先确认浏览器信任证书，不要忽略安全警告。
                                {mobile.generated &&
                                    "当前为自签名证书；不支持直接信任时请配置内网签发的 mobile.crt 和 mobile.key。"}
                            </p>
                            <label>
                                开放设备
                                <select value={device} onChange={e => choose(e.target.value)}>
                                    <option value="">选择在线设备</option>
                                    {data.devices
                                        .filter(d => data.mirror && d.state === "device")
                                        .map(d => (
                                            <option key={d.id} value={d.id}>
                                                {d.alias || d.model} · {d.serial}
                                            </option>
                                        ))}
                                </select>
                            </label>
                            <label>
                                <input
                                    type="checkbox"
                                    checked={control}
                                    onChange={e => allow(e.target.checked)}
                                />
                                允许控制（接管会暂停自动化）
                            </label>
                            <button
                                disabled={!device}
                                onClick={async () => {
                                    if (await submit({ op: "invite", device, control }))
                                        allow(false);
                                }}
                            >
                                生成一次性配对码
                            </button>
                            {mobile.invite && (
                                <>
                                    <p>
                                        2 分钟内扫码，仅使用一次。重新生成将替换旧码，请勿分享截图。
                                    </p>
                                    <QRCodeSVG
                                        value={mobile.invite}
                                        size={196}
                                        marginSize={4}
                                        title="移动配对二维码"
                                    />
                                </>
                            )}
                            {mobile.pairs.map(pair => {
                                const d = data.devices.find(d => d.id === pair.device);
                                return (
                                    <div key={pair.id} className="actions">
                                        <small>
                                            {d?.alias || d?.model} · {pair.device.slice(0, 8)} ·{" "}
                                            {pair.address || "待扫码"} ·{" "}
                                            {pair.control ? "可控制" : "只读"} ·{" "}
                                            {new Date(pair.expires).toLocaleTimeString()} 到期
                                        </small>
                                        <button
                                            onClick={() =>
                                                void submit({ op: "unpair", id: pair.id })
                                            }
                                        >
                                            撤销配对
                                        </button>
                                    </div>
                                );
                            })}
                        </>
                    )}
                </article>
            </div>
        </>
    );
}
