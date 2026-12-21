import { useState } from "react";
import { saveLogin } from "./adminSession";

export default function Login({ password, ready }: { password: boolean; ready: () => void }) {
    const [busy, setBusy] = useState(false);
    const [error, fail] = useState("");
    return (
        <main className="login">
            <h1>Staff Device Bridge</h1>
            <article>
                {password ? (
                    <form
                        onSubmit={async event => {
                            event.preventDefault();
                            if (busy) return;
                            const form = new FormData(event.currentTarget);
                            const remember = form.has("remember");
                            setBusy(true);
                            try {
                                const response = await fetch("/api/login", {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({
                                        password: form.get("password"),
                                        remember,
                                    }),
                                    signal: AbortSignal.timeout(10000),
                                });
                                if (!response.ok)
                                    throw Error((await response.text()) || "登录失败");
                                saveLogin(await response.text(), remember);
                                ready();
                            } catch (e) {
                                fail(e instanceof Error ? e.message : "管理服务不可用");
                            } finally {
                                setBusy(false);
                            }
                        }}
                    >
                        <label>
                            管理密码
                            <input
                                name="password"
                                type="password"
                                autoComplete="current-password"
                                maxLength={128}
                                required
                            />
                        </label>
                        <label>
                            <input type="checkbox" name="remember" /> 记住登录 7 天（仅限私人电脑）
                        </label>
                        {error && <p role="alert">{error}</p>}
                        <button className="primary" disabled={busy}>
                            {busy ? "正在登录…" : "登录"}
                        </button>
                    </form>
                ) : (
                    <p>
                        请在接手机的电脑上打开 Server 启动时输出的完整 Admin
                        链接，首次设置管理密码。
                    </p>
                )}
            </article>
        </main>
    );
}
