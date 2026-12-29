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
    mixed?: boolean;
};
export const initialOptions: LaunchOptions = {
    target: "",
    group: "",
    local: false,
    daemon: true,
    usbHost: false,
    mixed: false,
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
    const mixed = !groupPage && options.mixed && data.usbEnabled;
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
                        value={usbHost ? "usb" : mixed ? "mixed" : "shared"}
                        onChange={e =>
                            change({
                                ...options,
                                usbHost: e.target.value === "usb",
                                mixed: e.target.value === "mixed",
                            })
                        }
                    >
                        <option value="shared">普通共享</option>
                        <option value="mixed">混合接入 · 逐台选择共享或 USB 独占（预览）</option>
                        <option value="usb">USB 独占 · 统一宿主服务（预览）</option>
                    </select>
                </label>
            )}
            {usbHost && (
                <small>
                    仅适用于已安装并启动 staff-device-usb 的受支持 Linux Docker
                    宿主机。地址须与宿主服务配置完全一致。容器内须有原版 adb 和空闲端口；请单独保留
                    Android 调试密钥。独占期间暂停该机的共享和扫码投屏，容器 ADB
                    就绪后可在管理页操作。宿主也用 ADB 或 Fastboot 时请先看「常用命令 → Docker
                    宿主机」的隔离说明。
                </small>
            )}
            {mixed && (
                <small>
                    混合接入使用独立身份，审批时逐台分配，不能加入权限组。需匹配版本的独立宿主服务
                    staff-device-usb，地址须与宿主配置一致；容器内需 Linux 原版 adb 和空闲端口。
                    请勿同时启用旧 USB 参数或环境变量 STAFF_DEVICE_USB_HOST、STAFF_DEVICE_USBIP。
                </small>
            )}
            {!groupPage && !data.usbEnabled && (options.usbHost || options.mixed) && (
                <button onClick={() => change({ ...options, usbHost: false, mixed: false })}>
                    改用普通共享
                </button>
            )}
            {!groupPage && !options.usbHost && !options.mixed && (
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
                请使用配套的 Client {clientVersion}，升级时先停止旧版客户端。
                仅限可信隔离网络，传输不加密。每个新身份都需核对指纹并审批。
            </small>
        </>
    );
}

export function LaunchCommand({ data, options }: Pick<CommandProps, "data" | "options">) {
    const { usbHost, mixed } = options;
    if ((usbHost || mixed) && !data.usbEnabled)
        return <p role="alert">Server 未启用 USB 导出，请重新选择接入方式。</p>;
    const command = clientCommand(
        endpointFor(data, options.target),
        options.local,
        usbHost || mixed ? "" : options.group,
        options.daemon,
        usbHost,
        mixed,
    );
    if (!command)
        return <p role="alert">组名须为 1–64 位英文字母、数字或 ._-，首位须为字母或数字。</p>;
    return <Command label="Client 启动命令" key={command} command={command} />;
}

// Local operator instructions only. Keep maintenance visible even after Server
// has disabled USB export. Never run host commands from a browser session.
function UsbHostCommands({ data, options }: Pick<CommandProps, "data" | "options">) {
    const endpoint = endpointFor(data, options.target);
    const [host] = endpoint.split(":");
    const installable =
        data.usbEnabled &&
        data.network.hosts.includes(host) &&
        !host.startsWith("127.") &&
        /^(?:\d{1,3}\.){3}\d{1,3}:[1-9]\d{0,4}$/.test(endpoint);
    return (
        <>
            <h2>Docker 宿主机 · USB 独占（预览）</h2>
            <article>
                <strong>普通共享无需安装。以下命令只供管理员在接收端宿主机手动执行。</strong>
                <p>
                    仅限可信隔离网络。宿主 ADB 可能抢占导入的手机，Fastboot 也可能枚举到它。
                    换端口或指定序列号不能隔离 USB。无法隔离宿主工具时，请用普通共享或专用宿主。
                </p>
                <small>
                    网页只提供命令，不检测或控制宿主。先按独立 staff-device-usb 包的 README
                    核对环境和来源。请在 root 所有、其他用户不可写、无链接的完整七文件目录中以 root
                    逐条操作。保留原包，失败即停。
                </small>
                <details>
                    <summary>宿主也要用 ADB 或 Fastboot 怎么办？</summary>
                    <p>
                        安装工具本身不冲突。宿主的 ADB 服务会自行扫描 USB，Fastboot 则直接访问设备。
                        只要能访问导入节点，即使不在终端执行 adb，宿主也可能抢占设备。
                    </p>
                    <p>
                        受管工具可由管理员在启动前单独隔离：只对宿主 ADB 服务和每个 Fastboot
                        进程隐藏接收端的专用 VHCI 总线目录。需核对总线归属与编号，不能与其他 USB/IP
                        业务混用。此方案仅在隔离模拟中验证，Staff
                        不修改宿主工具；已运行或单独启动的进程不受保护。
                    </p>
                    <Command
                        label="检查当前专用总线并打印工具隔离配置（只读）"
                        command="./staff-device-usb tool-isolation"
                    />
                    <small>
                        先启动宿主服务。输出仅供管理员审核，不能套给 Staff
                        服务或容器；失败或总线归属不清时不要使用。每次重启或重载模块后重新核对，不能沿用旧编号。
                    </small>
                </details>
                <details>
                    <summary>首次安装</summary>
                    {installable ? (
                        <>
                            <p>
                                核对上方客户端连接地址 {endpoint}，须与容器启动命令完全一致。
                                不要仅凭网页或同包清单信任安装文件和地址。
                            </p>
                            <Command label="核对安装文件" command="sha256sum -c SHA256SUMS" />
                            <Command
                                key={endpoint}
                                label="安装宿主服务（不启动）"
                                command={`./install.sh install --server ${endpoint} --trust-isolated-network`}
                            />
                        </>
                    ) : (
                        <p>
                            {data.usbEnabled
                                ? "请先选择宿主机可达的内网 IPv4 地址，不能用回环或通配地址安装。"
                                : "Server 未启用 USB 导出。首次安装前需在接手机的 Linux 电脑上启用 --usbip。"}
                        </p>
                    )}
                    {installable && <small>安装成功后，展开下方的「启动与状态」继续。</small>}
                </details>
                <details>
                    <summary>启动与状态</summary>
                    <Command label="启动并启用开机自启" command="./install.sh start" />
                    <small>启动后查状态，确认 active/running 且 StatusText=Ready。</small>
                    <Command label="查看宿主服务状态" command="./install.sh status" />
                    <Command
                        label="查看本次开机日志"
                        command="journalctl -u staff-device-usb.service -b --no-pager"
                    />
                </details>
                <details>
                    <summary>停止、升级或卸载</summary>
                    <p>
                        先归还全部设备，停用各 USB Client 的自动启动并停止 Client。
                        在办公电脑核对原设备、Android Shell 和归还告警。只归还一台无需停服务。
                    </p>
                    <Command label="停止并取消开机自启" command="./install.sh stop" />
                    <p>
                        再查状态：须为 inactive/dead、Result=success、disabled、无排队任务、
                        NFileDescriptorStore=0 且 inventory 为 empty 或 absent。
                        异常时保留原文件和记录，不要强制清理。停妥后按需二选一：
                    </p>
                    <Command
                        label="升级（在独立核验过的新版目录执行）"
                        command="./install.sh upgrade"
                    />
                    <small>升级保留配置，不自动启动。确认后执行上面的启动和状态命令。</small>
                    <Command
                        label="卸载宿主服务（在原包目录执行）"
                        command="./install.sh uninstall"
                    />
                    <small>
                        仅移除已核验的安装文件、收据和配置。不删运行记录、审批或身份，
                        不卸载内核模块。虚拟根集线器仍可见不代表手机未归还。
                    </small>
                </details>
                <details>
                    <summary>卸载后仍有 USB 模块？通常无需处理</summary>
                    <p>
                        服务启动时加载或复用 vhci_hcd，不另写开机加载配置。它与 usbip_core
                        都可能被其他程序使用。保留模块不会自动接回手机。
                    </p>
                    <p>
                        只有服务已正常卸载、确认没有导入设备且没有其他业务依赖该模块时，
                        管理员才可在宿主机手动执行 <kbd>rmmod vhci_hcd</kbd>。如仍需移除
                        usbip_core，须重新核实无人使用后再单独执行 <kbd>rmmod usbip_core</kbd>。
                        占用、报错或来源不明就保留，不要强制卸载。
                    </p>
                </details>
            </article>
        </>
    );
}

export function Commands(props: CommandProps) {
    const { data, options } = props;
    const client = clientPrefix(options.local);
    const [host, port] = data.endpoint.split(":");
    const server = "staff-device-server";
    const shared = !options.usbHost && !options.mixed;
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
                {shared && (
                    <p>
                        普通共享默认由 Client 监听 127.0.0.1:5037，无需逐个终端设置环境变量。
                        同一容器内共用回环网络的独立终端（包括之前打开的终端），只要原版 adb
                        未指定其他地址或端口，获批后就能直接使用。能访问此端口的进程共用同一份授权。
                    </p>
                )}
                {(shared || options.mixed) && (
                    <p>
                        统一入口只支持部分 ADB Server 协议。共享手机不支持 adb tcpip、adb usb 或
                        reverse。厂商程序与独立设备服务的区别见「兼容性检测」。
                        {options.mixed &&
                            "USB 手机的设备服务由容器内的原版 adb 处理。需要完整本机主机协议时请选纯 USB 独占。"}
                    </p>
                )}
                <small>
                    启动成功不代表已审批或设备已就绪。容器重启后须重新启动 Client。
                    平台会随终端回收后台进程时，请在容器启动流程中托管前台
                    Client（取消「后台运行」）。 每个环境单独保留私有的 STAFF_DEVICE_HOME 目录。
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
                    请使用配套的 Server。以下是通用示例，受管服务请沿用原启动配置，勿重复启动。PM2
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
            <UsbHostCommands data={data} options={options} />
        </section>
    );
}
