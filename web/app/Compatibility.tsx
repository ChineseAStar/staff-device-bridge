import { useState } from "react";
import type { Action, ClientView, DeviceView } from "../../shared/admin";

type Props = {
    d: DeviceView;
    submit: (action: Action) => Promise<boolean>;
};
export function Compatibility({ d, submit }: Props) {
    const [busy, setBusy] = useState(false);
    return (
        <section className="access">
            <strong>兼容性检测</strong>
            <p>仅检查当前模式，不会重启、解锁或切换设备。自检通过不代表兼容全部 ADB 命令。</p>
            <details>
                <summary>共享 ADB 能用哪些命令？</summary>
                <p>
                    共享入口只实现部分 ADB Server
                    协议。支持设备列表与选择、Shell、日志、文件同步和受限 forward。不支持
                    reverse、tcpip、usb、连接管理或厂商自定义的 host 请求。
                </p>
                <p>
                    手机上的厂商程序可用 adb shell 调用，结果取决于设备权限。独立的 vendor、odm、oem
                    设备服务需在「厂商扩展」为当前客户端和设备逐条登记。
                </p>
                <p>
                    混合接入的 5037 仍只支持部分主机请求，USB 设备服务交给容器内的原版 adb。
                    依赖原版 ADB Server 的工具优先使用纯 USB 独占。
                </p>
            </details>
            <button
                disabled={busy || !["device", "fastboot"].includes(d.state)}
                onClick={async () => {
                    setBusy(true);
                    try {
                        await submit({ op: "check", device: d.id });
                    } finally {
                        setBusy(false);
                    }
                }}
            >
                {busy ? "正在检测…" : "只读自检"}
            </button>
            {d.report && (
                <>
                    <small>最近一次 · {new Date(d.report.time).toLocaleTimeString("zh-CN")}</small>
                    {d.report.checks.map(c => (
                        <div className="event" key={c.name}>
                            <span>{c.name}</span>
                            <span>
                                {c.state === "pass"
                                    ? "通过"
                                    : c.state === "unknown"
                                      ? "待确认"
                                      : "未通过"}{" "}
                                · {c.detail}
                            </span>
                        </div>
                    ))}
                </>
            )}
        </section>
    );
}
export function Identity({ d, submit, assigned }: Props & { assigned: boolean }) {
    const [bootloader, setBoot] = useState(d.modes?.bootloader ?? "");
    const [fastbootd, setUserspace] = useState(d.modes?.fastbootd ?? "");
    const blocked = assigned || d.controlled || d.state !== "device";
    function bind(remove: boolean) {
        const modes = remove
            ? null
            : {
                  bootloader: bootloader.trim() || d.serial,
                  fastbootd: fastbootd.trim() || d.serial,
              };
        if (
            !confirm(
                modes
                    ? `请核对确实为同一台手机。登记后会自动沿用原分配：\nAndroid: ${d.serial}\nBootloader: ${modes.bootloader}\nFastbootd: ${modes.fastbootd}`
                    : "解除此手机的跨模式关联？",
            )
        )
            return;
        void submit({ op: "identity", device: d.id, serial: d.serial, modes });
    }
    return (
        <details className="access">
            <summary>多模式身份 · {d.modes ? "已登记" : "按原序列号识别"}</summary>
            <p>
                Android：{d.serial}。仅填已核实的本机序列号，留空沿用
                Android。若两者不同，需设备能通过 is-userspace 确认当前模式，否则不会开放通道。
            </p>
            <label>
                Bootloader 序列号
                <input
                    value={bootloader}
                    placeholder={d.serial}
                    disabled={blocked}
                    onChange={e => setBoot(e.target.value)}
                />
            </label>
            <label>
                Fastbootd 序列号
                <input
                    value={fastbootd}
                    placeholder={d.serial}
                    disabled={blocked}
                    onChange={e => setUserspace(e.target.value)}
                />
            </label>
            {blocked ? (
                <small>修改前请返回 USB ADB、结束控制并撤销授权。</small>
            ) : (
                <div className="actions">
                    <button onClick={() => bind(false)}>确认登记</button>
                    {d.modes && <button onClick={() => bind(true)}>解除关联</button>}
                </div>
            )}
        </details>
    );
}
function lines(text: string) {
    return text
        .split("\n")
        .map(line => line.trim())
        .filter(Boolean);
}
export function Extensions({
    d,
    owner,
    usbAvailable,
    submit,
}: Props & { owner: ClientView; usbAvailable: boolean }) {
    const assigned = owner.extensions?.[d.id];
    const [adb, setAdb] = useState(assigned?.adb.join("\n") ?? "");
    const [boot, setBoot] = useState(assigned?.fastboot.join("\n") ?? "");
    const enabled = owner.fastboot.includes(d.id) && usbAvailable;
    function grant(clear: boolean) {
        const rules = clear
            ? { adb: [], fastboot: [] }
            : { adb: lines(adb), fastboot: enabled ? lines(boot) : [] };
        if (
            !clear &&
            !confirm(
                `仅允许 ${owner.name}（${owner.id.slice(0, 8)}） 在此设备上使用所列请求？厂商请求可能改变设备状态。变更会断开对应通道。`,
            )
        )
            return;
        void submit({ op: "extensions", device: d.id, client: owner.id, rules });
    }
    return (
        <details className="access">
            <summary>厂商扩展 · {assigned ? "已单独授权" : "默认关闭"}</summary>
            <p>
                仅授权给 {owner.name}（{owner.id.slice(0, 8)}
                ），不与其他实例共享。每行是一条已核实的完整协议请求，不是 Shell
                命令，不支持通配符。普通 adb shell 无需登记。
            </p>
            <label>
                ADB 设备服务
                <textarea
                    rows={2}
                    placeholder="vendor:status"
                    value={adb}
                    onChange={e => setAdb(e.target.value)}
                />
            </label>
            {enabled ? (
                <label>
                    Fastboot USB 诊断命令
                    <textarea
                        rows={2}
                        placeholder="oem get-version"
                        value={boot}
                        onChange={e => setBoot(e.target.value)}
                    />
                </label>
            ) : (
                <small>Fastboot 扩展需要 USB 组件和独立的 Fastboot 基础授权。</small>
            )}
            <div className="actions">
                <button onClick={() => grant(false)}>更新扩展授权</button>
                {assigned && <button onClick={() => grant(true)}>清除扩展</button>}
            </div>
        </details>
    );
}
