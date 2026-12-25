import { useRef, useState } from "react";
import type { Dashboard } from "../../shared/admin";
import { clientCommand, clientPrefix, clientVersion } from "../../shared/client";

export function Command({ label, command }: { label: string; command: string }) {
    const field = useRef<HTMLTextAreaElement>(null);
    const [notice, notify] = useState("");
    async function copy() {
        try {
            await navigator.clipboard.writeText(command);
            notify("已复制");
        } catch {
            // LAN HTTP pages may not expose Clipboard API. Leave the text selected
            // for manual copying if the browser also rejects the legacy command.
            const text = field.current;
            if (!text) return;
            text.focus();
            text.select();
            try {
                if (document.execCommand("copy")) return notify("已复制");
            } catch {
                /* manual copy below */
            }
            notify("请手动复制已选中的命令");
        }
    }
    return (
        <div className="command">
            <div className="row">
                <strong>{label}</strong>
                <button aria-label={`复制${label}`} onClick={copy}>
                    复制
                </button>
            </div>
            <textarea
                ref={field}
                aria-label={label}
                readOnly
                rows={command.length > 68 ? 3 : 2}
                spellCheck={false}
                value={command}
                onClick={e => e.currentTarget.select()}
            />
            {notice && <small role="status">{notice}</small>}
        </div>
    );
}

export type LaunchOptions = {
    target: string;
    group: string;
    local: boolean;
    daemon: boolean;
    usbHost: boolean;
};
export const initialOptions: LaunchOptions = {
    target: "",
    group: "",
    local: false,
    daemon: true,
    usbHost: false,
};
export type CommandProps = {
    data: Dashboard;
    options: LaunchOptions;
    change: (options: LaunchOptions) => void;
};

function hostFor(data: Dashboard, target: string) {
    const { hosts } = data.network;
    return hosts.includes(target) ? target : (hosts.find(h => h !== "127.0.0.1") ?? "127.0.0.1");
}
export function endpointFor(data: Dashboard, target: string) {
    return data.endpoint.replace(/^0\.0\.0\.0:/, `${hostFor(data, target)}:`);
}

export function ConnectionOptions({
    data,
    options,
    change,
    groupPage = false,
}: { groupPage?: boolean } & CommandProps) {
    const usbHost = !groupPage && options.usbHost && data.usbEnabled;
    return (
        <>
            {data.endpoint.startsWith("0.0.0.0:") && (
                <label>
                    客户端连接地址
                    <select
                        value={hostFor(data, options.target)}
                        onChange={e => change({ ...options, target: e.target.value })}
                    >
                        {data.network.hosts.map(h => (
                            <option key={h}>{h}</option>
                        ))}
                    </select>
                </label>
            )}
            {endpointFor(data, options.target).startsWith("127.") && (
                <small>回环地址仅适用于同一网络环境。远程 Docker 请改用客户端可达的内网 IP。</small>
            )}
            {!groupPage && data.usbEnabled && (
                <label>
                    接入方式
                    <select
                        value={usbHost ? "usb" : "shared"}
                        onChange={e => change({ ...options, usbHost: e.target.value === "usb" })}
                    >
                        <option value="shared">普通共享</option>
                        <option value="usb">USB 独占 · 统一宿主服务（预览）</option>
                    </select>
                </label>
            )}
            {usbHost && (
                <small>
                    仅适用于已安装并启动 staff-device-usb 的受支持 Linux Docker
                    宿主机。地址须与宿主服务配置完全一致。容器内须有原版 adb 和空闲端口；请单独保留
                    Android 调试密钥。独占期间该机的共享、网页投屏和终端暂停。
                </small>
            )}
            {!groupPage && !usbHost && (
                <label>
                    申请权限组（可选，--group）
                    <input
                        value={options.group}
                        placeholder="留空为独立客户端"
                        spellCheck={false}
                        autoCapitalize="none"
                        onChange={e => change({ ...options, group: e.target.value })}
                    />
                </label>
            )}
            <div className="actions">
                <label>
                    <input
                        type="checkbox"
                        checked={options.daemon}
                        onChange={e => change({ ...options, daemon: e.target.checked })}
                    />
                    后台运行（-d）
                </label>
                <label>
                    <input
                        type="checkbox"
                        checked={options.local}
                        onChange={e => change({ ...options, local: e.target.checked })}
                    />
                    离线运行当前目录的已校验安装包（默认用已安装的 CLI）
                </label>
            </div>
            <small>
                Client {clientVersion} 尚未发布，请使用与 Server 同批构建的版本。
                仅限可信隔离网络，传输不加密。每个新身份都需核对指纹并审批。
            </small>
        </>
    );
}

export function LaunchCommand({ data, options }: Pick<CommandProps, "data" | "options">) {
    const usbHost = data.usbEnabled && options.usbHost;
    const command = clientCommand(
        endpointFor(data, options.target),
        options.local,
        usbHost ? "" : options.group,
        options.daemon,
        usbHost,
    );
    if (!command)
        return <p role="alert">组名须为 1–64 位英文字母、数字或 ._-，首位须为字母或数字。</p>;
    return <Command label="Client 启动命令" key={command} command={command} />;
}

export function Commands(props: CommandProps) {
    const { data, options } = props;
    const client = clientPrefix(options.local);
    const [host, port] = data.endpoint.split(":");
    const server = "staff-device-server";
    const commands = [
        ["查看运行状态", `${client} status`],
        ["查看后台日志（最近 50 行）", `${client} logs`],
        ["等待设备就绪", `${client} wait-ready --timeout 180`],
        ["查看设备列表", "adb devices -l"],
        ["按序列号检查 Shell", "adb -s SERIAL shell echo ok"],
        ["查询状态（JSON）", `${client} status --json`],
        ["停止客户端", `${client} stop`],
        ["查看 Client 版本", `${client} --version`],
        ["查看 Client 帮助", `${client} --help`],
    ];
    return (
        <section>
            <h2>常用命令</h2>
            <article>
                <strong>客户端接入 · Docker 初始化</strong>
                <ConnectionOptions {...props} />
                <LaunchCommand data={data} options={options} />
                <p>
                    请在首次运行 adb 命令前启动 Client，每个容器一次。留空本地 5037
                    端口，不要对外开放。端口占用时启动失败，不会强停已有服务。
                </p>
                <small>
                    后台启动成功不代表已审批或设备已就绪。托管前台进程时取消勾选「后台运行」。每个环境单独保留私有的
                    STAFF_DEVICE_HOME 目录。
                </small>
            </article>
            <h2>客户端 · 在同一容器执行</h2>
            <p>
                将 SERIAL 换成设备列表中的真实序列号。多设备等待时用 --device 指定状态中的设备 ID
                或在线序列号。自定义端口时，启动、查询、等待、日志和停止都要加相同的 --adb-port
                PORT，原版命令使用 adb -P PORT。
            </p>
            <article className="toolGrid">
                {commands.map(([label, command]) => (
                    <Command key={command} label={label} command={command} />
                ))}
            </article>
            <h2>服务端 · 在接手机的电脑执行</h2>
            <article>
                <small>
                    请先安装配套的本地 Server 包。启动示例使用当前地址和端口，请勿重复启动。PM2
                    示例仅适用于已托管且命名为 staff-device 的进程。
                </small>
                <Command
                    label="前台启动 Server"
                    command={`${server}${data.usbEnabled ? " --usbip" : ""} --host ${host} --port ${port} --web-port ${location.port || "80"}`}
                />
                <Command label="列出网卡" command={`${server} --list-interfaces`} />
                <Command label="查看 PM2 日志" command="pm2 logs staff-device --lines 50" />
                <Command label="重启 PM2 服务" command="pm2 restart staff-device" />
            </article>
        </section>
    );
}
