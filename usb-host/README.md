# staff-device-usb：独立 Linux 宿主服务（限定预览）

每台接收端宿主机只装一份，由本机 root 和 systemd 管理。办公电脑运行 Server `--usbip`；容器中的 Client 选择 `--usb-host` 或 `--mixed`。普通共享仍是默认。各模式不自动切换。

**要在 USB 独占期间用网页操作手机，请使用同批源码的新 Server、新 Client 和本次重新构建的宿主服务。** 旧包或旧服务仍可按原方式使用 USB，但不支持这些网页操作，版本号也可能与新包相同。既有宿主请安排维护窗口，[归还设备、停服并升级一次](#查询归还维护与回退)，无需逐容器安装宿主服务或重建容器。旧式 slot（Client `--usbip`）另用同批新版 `usb-receiver`，不与本服务混用。

**验证范围**：build9 在隔离接收端用三星 SM-S9260 真机完成独占投屏、控制、Android 终端、休眠修改恢复和归还；另一次与原机 ADB 上的第二台手机同批修改并恢复休眠。双独占投屏、同一 `--mixed` Client 和整个容器重启使用的是合成手机，不等于双真机独占或后续源码的真机验收。

**只用于明确互信的隔离网络、可信的专用宿主及容器。** 设备流会进入宿主内核；审批和客户端签名不能替代传输加密或服务器身份认证。必须信任上游、DNS 和网络路径，不接入公网或不互信的多租户环境。服务只向管理员固定的 Server 建立设备连接，没有远端管理接口；不要对外开放 ADB、裸 USB/IP、Docker API 或宿主控制端口。

## 安装前逐项核对

- **仅限 Linux x86-64、Ubuntu 24.04（已验证内核 6.8.0-138-generic）、systemd 255、cgroup v2、Docker 29.1.3（systemd cgroup 驱动）、runc 1.3.4** 及已识别的默认设备策略。由管理员核对版本和驱动；安装器不查询 Docker API，`check` 成功也不代表容器一定获准。需要宿主原有的 Bash、GNU 工具、`flock`、systemd、`modprobe` 和匹配内核的 `vhci_hcd`。不要让宿主 ADB 或其他接收器抢占导入的设备。
- **只验证过两种非特权容器**：UID/GID `0:0`、默认能力；或 `1000:1000`、移除全部能力且启用 `no-new-privileges`。均需默认 seccomp、独立 PID/挂载命名空间及私有可写 `/dev`。不支持 rootless、用户命名空间映射、自定义设备策略或任意 UID。不要给容器特权、额外能力或设备规则，不进行 USB/宿主目录挂载，不接入 Docker socket。无需修改 Docker 全局设置或重建合规容器。
- 统一服务不是无权限方案。它在宿主读取 `/proc`、`/sys` 和容器私有 `/dev`，核验 Client 进程与当前策略，提供本地端点并按授权创建单个 USB 节点、临时调整对应容器的设备访问规则。不要用隔离这些路径的 unit 覆盖项。不要同时运行旧 slot 接收器。

## 获取 0.3.0 宿主服务

普通共享不需要此服务。使用 USB 时，核对 `server-v0.3.0` 和 `client-v0.3.0` 对应相同提交。使用该 Server 标签成功发布流程的 `usb-host-linux-amd64` 构建产物，或从同一提交按下文构建。此服务不包含在 npm 包内。核对来源、提交、归档摘要及内部清单，检查 `--version` 为 `0.3.0`，不要混用早期预览包。版本号不改变上面的宿主和隔离要求。

## 从源码生成离线交付目录

构建机在仓库的 `usb-host/` 内操作。这里是独立 Go module，`go.mod` 声明 Go 1.23.12；使用已安装的兼容 Go 工具链、GNU Make 和 Bash。先备齐依赖，再离线打包。宿主不需要 Go、Node.js、Client 或外网下载。

```sh
cd usb-host
export GOTOOLCHAIN=local GOWORK=off
# 有网络的构建机可在这一步从受信的 Go 模块源填充缓存：
go mod download
```

完全离线构建时，先从可信构建机转入同一份 `go.mod`、`go.sum` 对应的完整模块缓存（含下载缓存），指定 `GOMODCACHE`，跳过上面的联网步骤。两种情况都在 `usb-host/` 执行：

```sh
export GOTOOLCHAIN=local GOWORK=off GOPROXY=off GONOPROXY=none
go mod download
go mod verify
make package
cd dist/staff-device-usb-linux-amd64
sha256sum -c SHA256SUMS
```

`make package` 固定 Linux/amd64、`CGO_ENABLED=0`、只读模块、离线构建。目标目录必须不存在；再次构建可用 `make package OUT=/path/to/new-release`。可用 `GO=/path/to/go` 指定已安装的编译器。构建会按实际依赖收集许可，优先使用 `GOROOT/LICENSE`，也支持发行版同前缀的 Go `copyright`；若找不到，请用 `make package GO_LICENSE=/path/to/go-license` 提供与实际编译器匹配的许可。

仅分发整个目录中的 `staff-device-usb`、`staff-device-usb.service`、`install.sh`、`README.md`、项目 `LICENSE`、`THIRD_PARTY_NOTICES.txt` 和 `SHA256SUMS`。保留每版原包。从可信独立渠道核对清单来源和摘要；同包校验和本身不能证明来源。**运行任何脚本前**，由管理员将整个目录复制到宿主受保护路径，目录和文件由 root 所有，组和其他用户不可写，不使用链接。

## 本机 root 一次安装

以下均为将来在目标宿主的可信交付目录内执行的命令。把 `192.168.1.100:9528` 替换为办公电脑实际的内网设备地址。各步失败即停，先查状态，不重复覆盖安装，不并发维护。

```sh
sha256sum -c SHA256SUMS
./staff-device-usb --help
./staff-device-usb --version
./install.sh install --server 192.168.1.100:9528 --trust-isolated-network
./install.sh start
./install.sh status
```

- `install` 只安装并让 systemd 重读 unit，不启动。安装目标为 `/usr/local/lib/staff-device-usb/staff-device-usb`、`/etc/systemd/system/staff-device-usb.service` 和 `/etc/staff-device-usb.conf`。安装目录内另存 root 私有的 `SHA256SUMS` 用于核对三者，未知或被改写的文件不会被接管。
- 配置为 root 私有的 `EnvironmentFile`，**仅一行** `STAFF_DEVICE_SERVER=192.168.1.100:9528`。必须为小写 DNS 名或 IPv4 加显式十进制端口 `1–65535`，不加前导零、协议、空格或引号。不支持 IPv6、通配地址或额外变量。更换上游须先归还并干净卸载，再按新地址重新确认信任、安装和审批。
- `start` 明确启用开机启动并启动原 unit。只有管理员授权的 unit 在启动前调用 `modprobe vhci_hcd`（已加载则复用），无需每个容器加载。`serve` 只允许正式 unit 启动，等到就绪通知后安装器才调用带配置的只读 `check`。启动失败不自动回滚或清除失败状态，开机启动可能已启用，请查 `status` 和日志。
- 二进制无参数同 `--help`。下列只读检查不加载模块、不连接上游；模块尚未加载时可失败。第二条额外校验地址格式，不验证服务可达性。

```sh
./staff-device-usb check
STAFF_DEVICE_SERVER=192.168.1.100:9528 ./staff-device-usb check
```

## 可选：隔离接收端宿主的 ADB 和 Fastboot

仅限上述已验证基线。安装启动后、接入前，由管理员确认 `vhci_hcd.0` 的两条总线均为本产品专用；隔离会隐藏同一总线上的所有设备。模块已加载且总线稳定时，在宿主交付目录运行：

```sh
./staff-device-usb tool-isolation
```

命令只读，核对 USB 2 和 USB 3 根集线器、当前总线号及对应设备节点。核验失败时非零退出，标准输出无片段；不要猜测编号。成功时只打印 `[Service]` 和 `TemporaryFileSystem=` 片段，不写配置、不挂载、不加载模块、不启停服务。

管理员核对后，仅将片段用于**新受管的宿主 ADB 服务进程和每个 Fastboot 进程**的 systemd unit，使其在私有挂载命名空间内看到空的只读总线目录。不要应用到全局 `/dev`、容器或 `staff-device-usb.service`。只隔离 `adb` 客户端对已有 ADB 服务无效；不要为此重启现有服务。宿主重启、模块重载或总线变化后，使用前必须重新生成并核对，不能沿用旧编号。未受管进程不受限制；无法保证专用或隔离时，请改用普通共享或专用接收环境。

## 日常接入

办公电脑用匹配版本的 `staff-device-server --usbip --host 192.168.1.100` 启用导出。容器内安装同批 Client 和原版 `adb`，保留空闲的本地 ADB 端口；在任何可能启动 ADB 的工具之前执行。每容器只启动一次：

```sh
staff-device-client --usb-host --server 192.168.1.100:9528 --name lab1 -d
staff-device-client status --json
```

语法为 `staff-device-client --usb-host --server HOST[:PORT] [--name NAME] [-d]`。省略端口时为 9528，补全后必须与宿主配置完全一致，不要互换域名和 IP。前台运行去掉 `-d`；不与 `--usbip`、`STAFF_DEVICE_USBIP=1` 或 `--group` 混用。Client 管理自己的回环 ADB，容器仅经本地端点请求服务，不能选择另一个上游。每个环境单独保管可写的客户端身份目录（默认 `~/.staff-device`）和 `~/.android`，不要共用密钥。

在 Server 管理页核对完整指纹、选择设备并批准 USB 独占，在手机上核验并允许容器的独立调试密钥。启动成功不等于获批或 Android 就绪。`status` 取得设备 ID 后，可执行 `staff-device-client wait-ready --device DEVICE_ID --timeout 180 --json`。

**混合接入（可选）**：将上面的 `--usb-host` 替换为 `--mixed`，清除旧 USB 环境开关。新身份需单独审批，按手机选择普通共享或 USB 独占。仅 USB 分配会导入设备；共享数据也经此服务转到固定上游。容器默认 5037 为统一入口，另有随机回环端口的原版 adb；需要完整原版 ADB Server 协议时使用纯 `--usb-host`。不要开放任何回环端口或在不互信用户间共用容器。

### 独占期间的管理页操作

- **入口**：Android 手机挂载并允许容器调试后，须在容器 ADB 中有唯一匹配的 USB `device` 且 Shell 可用。管理员登录后可在「设备管理」原 USB 卡片重开只读投屏、控制或 ADB 终端，也可设置和恢复充电常亮、自动休眠（支持批量）。投屏和控制仍需 scrcpy，每机同时只允许一个控制会话。独占期间普通共享及手机扫码投屏仍暂停；同机 TCP 入口、多模式身份和兼容性自检不走此通道。
- **连接**：容器 Client 复用本地 ADB 的确切 `transport_id`，每次操作经本服务向固定 Server 单独建立签名通道。统一 Go 服务按容器独立限流：控制、USB 和共享合计最多 40 条，网页另限 6 条。含尚未验签的握手在内，每容器总计最多 46 条，超限只拒绝新连接。接收端 Client 按固定 SHA-256 校验 scrcpy-server，无运行时 npm 依赖。网页终端只执行手机 Android Shell，权限并非只读。此通道不开放宿主或容器 Linux Shell、文件接口、通用代理、网络或端口访问、Docker API。
- **中断**：网页操作不主动断开业务，但人工操作和自动化可能相互影响。切换接入方式或设备模式（如进入 Fastboot）、重新枚举、更换 ADB 连接、掉线、暂停或撤权都会结束旧会话。**暂停远程访问会触发 USB 归还**。不自动重放，返回 Android 并重新核验后手动重开。屏幕设置可能已写入，断开不会回滚，请逐机核对。

## 查询、归还、维护与回退

```sh
# 宿主 root，交付目录内；这两条只读
./install.sh status
journalctl -u staff-device-usb.service -b --no-pager
```

正常服务应为 `active/running`、`StatusText=Ready`。状态查询展示 systemd 状态、`NFileDescriptorStore` 和 `inventory`，命令本身成功不表示服务健康。运行中有 FD 和记录可以是正常的；128 是存储句柄上限，不是设备数。每个等待审批或已接入的容器需 5 个句柄，另加每台挂接设备 2 个。实际并发还受 VHCI 可用端口和上游限制。容量不足时拒绝新接入，先让不再使用的 Client 正常退出。

Client 首次启动限时等待本地端点、自己的 ADB 和固定上游的协议握手。先启动宿主服务并确保能访问 Server；未成功启动的 Client 须修复后重试。成功后断线会重新连接；`-d` 会监护工作进程，ADB 退出和工作进程异常退出都有重试上限。不会用已存在的 ADB 代替自己的进程。整个容器或宿主机重启后，由原有启动流程重新启动 Client。

服务先在容器私有 `/dev` 用随机临时名创建端点或单个设备节点，登记清理引用后才发布为正式路径。异常退出可能留下未发布的临时项，找不到原引用时不按路径猜测删除。不要改名、替换或手动管理这些对象，不能与其他设备管理工具共用此目录。清理存储或设备策略结果不明确时，服务会暂停接入或隔离相应容器。

1. 只归还一台时，在管理页移除该分配，不停宿主服务。退出整个环境时结束任务，停止 Client 的外部自动启动，在容器内用原账号执行 `staff-device-client stop`。在办公电脑确认手机回到预期模式、序列号一致、Android Shell 可用且无归还告警。停止本身不代表归还成功或撤销审批。
2. 维护前停止所有 USB 和混合 Client，确认所有设备已归还。宿主 root 在原包目录显式停止，正常运行中的服务允许带着记录进入排空（程序最多等待 18 秒，unit 停止超时 25 秒）。停妥才撤销本服务的标准开机链接。

    ```sh
    ./install.sh stop
    ./install.sh status
    ```

3. 仅在原 unit `inactive/dead`、`Result=success`、未启用、无排队任务、`NFileDescriptorStore=0` 且 `inventory=absent` 或 `empty` 时继续。`/run/staff-device-usb/inventory` 若存在，只接受 root 单链接普通文件、权限 `0600`、内容恰好为两个字节 `{}`（无换行）。**不要手动补写空记录。**
4. **升级**：在新版本的可信目录下再次核验清单，升级保留配置，不启动。确认后再显式启动：

    ```sh
    sha256sum -c SHA256SUMS
    ./install.sh upgrade
    ./install.sh start
    ./install.sh status
    ```

    **或卸载**：停妥后在可信包目录执行 `./install.sh uninstall`，仅移除经核验的安装文件、收据和配置；不删运行时目录或记录，不卸载模块，不改其他容器、Docker 配置或审批。若中途失败，停止操作并保留原包、文件及状态，交管理员核验，不强行覆盖。

5. **回退**：完成归还和上述停妥核对后，普通共享可在独立环境执行 `staff-device-client --server 192.168.1.100:9528 -d`。也可单独恢复已按旧流程配置的 slot 接收器及其专用容器，再在该容器执行 `staff-device-client --usbip --server 192.168.1.100:9528 -d`。清除不适用的 `STAFF_DEVICE_USB_HOST`、`STAFF_DEVICE_USBIP` 环境变量；不要把旧 slot 的挂载或权限配置套给统一服务。

**异常时优先保留证据。** `failed`、`DEGRADED`、启动受限、排空失败、FD 或记录未清或状态不明时，停止新接入，保留原 unit、二进制、配置、运行时目录和 systemd 保存的句柄，由管理员核对日志和原容器状态。不要 `reset-failed`、清 FD 存储、删记录、卸模块、强制重启或用升级/重装绕过。unit 的故障重启有退避和启动次数限制；同一次宿主启动内保留的句柄及记录仅用于核验、撤销遗留权限，不会恢复 USB 会话或重新授权。它们不是跨宿主重启的持久备份。
