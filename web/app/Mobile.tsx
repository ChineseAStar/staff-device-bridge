import { useEffect, useState } from "react";
import type { MobileView } from "../../shared/admin";
import Mirror, { BrowserCheck } from "./Mirror";

export default function Mobile() {
    const [data, set] = useState<MobileView>();
    const [error, fail] = useState("");
    const [view, show] = useState<"view" | "control">();
    useEffect(() => {
        let stopped = false;
        let timer: number;
        const code = location.hash.match(/^#pair=([a-f0-9]{64})$/)?.[1];
        if (code) {
            history.replaceState(null, "", "/");
            sessionStorage.removeItem("staff.mobile");
        }
        async function poll(invite?: string) {
            try {
                if (invite) {
                    const res = await fetch("/api/pair", {
                        method: "POST",
                        headers: { Authorization: `Bearer ${invite}` },
                        signal: AbortSignal.timeout(5000),
                    });
                    if (!res.ok) throw Error("邀请已过期或已使用，请重新扫码");
                    sessionStorage.setItem("staff.mobile", await res.text());
                }
                const token = sessionStorage.getItem("staff.mobile");
                if (!token) throw Error("请扫描本机管理页中的配对二维码");
                const response = await fetch("/api/state", {
                    headers: { Authorization: `Bearer ${token}` },
                    signal: AbortSignal.timeout(5000),
                });
                if (!response.ok) throw Error("配对已失效，请重新扫码");
                const state: MobileView = await response.json();
                if (stopped) return;
                set(state);
                if (!state.online) show(undefined);
                timer = window.setTimeout(poll, 2000);
            } catch (e) {
                if (!stopped) {
                    set(undefined);
                    show(undefined);
                    fail(e instanceof Error ? e.message : "连接中断");
                }
            }
        }
        void poll(code);
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, []);
    return (
        <main>
            <h1>Staff Device Bridge</h1>
            {error && <p role="alert">{error}</p>}
            {data && (
                <article className={view ? "phone expanded" : "phone"}>
                    <div className="row">
                        <strong>{data.name}</strong>
                        <span className="tag">{data.control ? "可控制" : "只读"}</span>
                    </div>
                    {!data.online ? (
                        <p>设备离线或投屏不可用</p>
                    ) : (
                        <div className="actions">
                            {view !== "view" && (
                                <button onClick={() => show("view")}>只读投屏</button>
                            )}
                            {data.control && view !== "control" && (
                                <button
                                    disabled={data.controlled}
                                    onClick={() => {
                                        if (
                                            !data.owner ||
                                            confirm("接管会暂停该手机的自动化通道，是否继续？")
                                        )
                                            show("control");
                                    }}
                                >
                                    {data.controlled ? "其他页面控制中" : "控制设备"}
                                </button>
                            )}
                            {view && (
                                <button onClick={() => show(undefined)}>
                                    {view === "control" ? "结束控制" : "关闭投屏"}
                                </button>
                            )}
                        </div>
                    )}
                    {view && (
                        <div className="screen">
                            <Mirror
                                key={view}
                                mobile
                                id={data.device}
                                control={view === "control"}
                                owner={view === "control" ? data.owner : undefined}
                            />
                        </div>
                    )}
                </article>
            )}
            <BrowserCheck />
        </main>
    );
}
