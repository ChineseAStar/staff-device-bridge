import { useState } from "react";
import type { Action, Dashboard } from "../../shared/admin";

export default function Management({
    data,
    submit,
}: {
    data: Dashboard;
    submit: (action: Action) => Promise<boolean>;
}) {
    const { local, enabled, configured, sites, error } = data.management;
    const host = data.endpoint.split(":")[0];
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState("");
    const [changing, change] = useState(false);
    async function apply(action: Extract<Action, { op: "management" }>) {
        if (busy) return;
        setBusy(true);
        setMessage("");
        if (await submit(action)) {
            setMessage(
                changing
                    ? "管理密码已更新，其他登录已失效。"
                    : action.enabled
                      ? "已开启远程管理。"
                      : "已断开远程管理，管理密码仍有效。",
            );
            change(false);
        }
        setBusy(false);
    }
    const loopback = host === "127.0.0.1";
    return (
        <article>
            <div className="row">
                <strong>远程管理 · HTTPS</strong>
                <span className={enabled && !error ? "tag ok" : "tag"}>
                    {error ? "未启动" : enabled ? "已开启" : "已关闭"}
                </span>
            </div>
            {!local ? (
                <p>当前为远程管理。更改密码或关闭远程管理，请使用服务器本机控制台。</p>
            ) : (
                <>
                    {error && <p role="alert">{error}</p>}
                    <p>
                        与设备通道共用地址 {host}，端口为 {location.port || 80}
                        。管理权限包括设备控制和客户端审批。仅向可信管理电脑开放端口。
                    </p>
                    {host === "0.0.0.0" && (
                        <p>所有网卡可能包括公网和虚拟网卡。请先限制防火墙来源。</p>
                    )}
                    {loopback && (
                        <p>请先将设备通道设为可达的 IPv4 并重启 Server，再开启远程管理。</p>
                    )}
                    {sites.length > 0 && (
                        <p>先在管理电脑上核对并信任对应证书，再访问以下地址。不要跳过证书警告。</p>
                    )}
                    {sites.map(site => (
                        <div key={site.origin}>
                            <code>{site.origin}</code>
                            <details>
                                <summary>HTTPS 证书 · SHA256</summary>
                                <code>{site.fingerprint}</code>
                                {site.publicCert && (
                                    <a
                                        download={`staff-admin-${new URL(site.origin).hostname}.crt`}
                                        href={`data:application/x-pem-file,${encodeURIComponent(site.publicCert)}`}
                                    >
                                        下载管理公钥证书
                                    </a>
                                )}
                            </details>
                        </div>
                    ))}
                    {!configured || changing ? (
                        <form
                            key={String(configured)}
                            onSubmit={e => {
                                e.preventDefault();
                                const form = new FormData(e.currentTarget);
                                const password = String(form.get("password"));
                                if (password !== form.get("repeat"))
                                    return setMessage("两次输入的密码不一致。");
                                void apply({
                                    op: "management",
                                    enabled: configured ? enabled : true,
                                    password,
                                    currentPassword: configured
                                        ? String(form.get("current"))
                                        : undefined,
                                });
                            }}
                        >
                            {configured && (
                                <label>
                                    当前管理密码
                                    <input
                                        type="password"
                                        name="current"
                                        autoComplete="current-password"
                                        required
                                    />
                                </label>
                            )}
                            <label>
                                {configured ? "新管理密码" : "设置管理密码"}
                                <input
                                    type="password"
                                    name="password"
                                    placeholder="至少 12 个字符"
                                    autoComplete="new-password"
                                    minLength={12}
                                    maxLength={128}
                                    required
                                />
                            </label>
                            <label>
                                确认管理密码
                                <input
                                    type="password"
                                    name="repeat"
                                    autoComplete="new-password"
                                    minLength={12}
                                    maxLength={128}
                                    required
                                />
                            </label>
                            <small>
                                {configured
                                    ? "保存后其他管理登录及其投屏会话将失效。"
                                    : "设置后本机和远程都使用密码登录，原 Admin 链接密钥将失效。"}
                            </small>
                            <div className="actions">
                                <button
                                    className="primary"
                                    disabled={busy || (!configured && loopback)}
                                >
                                    {configured ? "保存新密码" : "允许远程管理"}
                                </button>
                                {configured && (
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => change(false)}
                                    >
                                        取消
                                    </button>
                                )}
                            </div>
                        </form>
                    ) : (
                        <div className="actions">
                            <button
                                disabled={busy || (!enabled && loopback)}
                                onClick={() => {
                                    if (
                                        enabled &&
                                        !confirm("关闭后远程管理员将立即断开，需在本机重新开启。")
                                    )
                                        return;
                                    void apply({ op: "management", enabled: !enabled });
                                }}
                            >
                                {enabled ? "关闭远程管理" : "允许远程管理"}
                            </button>
                            <button
                                disabled={busy}
                                onClick={() => {
                                    change(true);
                                    setMessage("");
                                }}
                            >
                                修改管理密码
                            </button>
                        </div>
                    )}
                    {message && <p role="status">{message}</p>}
                </>
            )}
        </article>
    );
}
