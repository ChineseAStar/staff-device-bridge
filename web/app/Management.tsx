import { useState } from "react";
import type { Action, Dashboard } from "../../shared/admin";

export default function Management({
    data,
    submit,
}: {
    data: Dashboard;
    submit: (action: Action) => Promise<boolean>;
}) {
    const { local, enabled, sites, error } = data.management;
    const host = data.endpoint.split(":")[0];
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState("");
    const [changing, change] = useState(false);
    async function changePassword(form: FormData) {
        if (busy) return;
        const password = String(form.get("password"));
        if (password !== form.get("repeat")) return setMessage("两次输入的密码不一致。");
        setBusy(true);
        setMessage("");
        if (
            await submit({
                op: "management",
                currentPassword: String(form.get("current")),
                password,
            })
        ) {
            setMessage("管理密码已更新，其他登录已失效。");
            change(false);
        }
        setBusy(false);
    }
    return (
        <article>
            <div className="row">
                <strong>远程管理 · HTTPS</strong>
                <span className={enabled && !error ? "tag ok" : "tag"}>
                    {error ? "未启动" : enabled ? "已开启" : "已关闭"}
                </span>
            </div>
            {!local ? (
                <p>当前使用 HTTPS 远程管理。</p>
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
                    {host === "127.0.0.1" && (
                        <p>仅限本机。将设备通道设为可达的内网 IPv4 并重启 Server 即可远程管理。</p>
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
                </>
            )}
            {changing ? (
                <form
                    onSubmit={e => {
                        e.preventDefault();
                        void changePassword(new FormData(e.currentTarget));
                    }}
                >
                    <label>
                        当前管理密码
                        <input
                            type="password"
                            name="current"
                            autoComplete="current-password"
                            required
                        />
                    </label>
                    <label>
                        新管理密码
                        <input
                            type="password"
                            name="password"
                            placeholder="至少 8 个字符"
                            autoComplete="new-password"
                            minLength={8}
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
                            minLength={8}
                            maxLength={128}
                            required
                        />
                    </label>
                    <small>保存后初始密码文件将删除，其他管理登录及其投屏会话将失效。</small>
                    <div className="actions">
                        <button className="primary" disabled={busy}>
                            保存新密码
                        </button>
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                                change(false);
                                setMessage("");
                            }}
                        >
                            取消
                        </button>
                    </div>
                </form>
            ) : (
                <button
                    onClick={() => {
                        change(true);
                        setMessage("");
                    }}
                >
                    修改管理密码
                </button>
            )}
            {message && <p role="status">{message}</p>}
        </article>
    );
}
