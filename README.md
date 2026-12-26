# Staff Device Bridge

将办公电脑已授权的 Android 设备共享给独立的 Docker、开发或自动化测试环境。办公电脑用原版 ADB 管理手机，提供 Web 控制台、投屏、设备分配和就绪检测。**普通共享已改为按真实序列号访问**：测试环境里直接用原版 `adb -s SERIAL`，无需逐台连接、挂载 USB 目录、安装宿主机接收器或给容器增加特权。需要本地 USB 节点或独立手机调试密钥时，另见 [Linux USB 独占预览](#linux-usb-独占预览)。

## 快速开始

**Server 0.2.8 和 Client 0.2.3 尚未发布。** 请用同一批构建并校验过的本地包一起升级，不要使用 npm 的 `latest`。既有身份和审批可沿用，但新旧共享程序不能混用。

**只在可信、隔离的网络使用，绝不直接暴露到公网。** 设备协议（TCP v2）、管理页和手机投屏均不验证服务器身份，也不提供传输加密。管理密码、令牌、设备命令和画面都可能被查看或篡改。审批授权的是**整个测试环境**：能访问本地 ADB 端口的用户和程序都能操作已分配的手机，包括执行 Shell、读写文件和重启。

### 安装配套本地包

办公电脑和容器都需要 Node.js 24+ 和 Android Platform Tools。可按[源码说明](#从源码运行与打包)生成安装包。在有两个包的目录用可信渠道取得的 `SHA256SUMS` 校验，失败就停止。按角色安装到独立前缀或专用镜像，不要覆盖运行中的服务。Server 首次安装需能获取运行依赖，Client 无运行时 npm 依赖。

```sh
sha256sum -c SHA256SUMS

# 接手机的办公电脑（Windows / Ubuntu）
npm install -g ./staff-device-server-0.2.8.tgz
staff-device-server --version

# 测试环境（例如 Docker 镜像）
npm install -g --offline ./staff-device-client-0.2.3.tgz
staff-device-client --version
```

下文和 Server 启动日志中的命令使用已安装的 CLI。若不安装 Client，可在安装包目录把 `staff-device-client` 替换为 `npx --offline -y --package ./staff-device-client-0.2.3.tgz staff-device-client`。两端均支持 `--help` / `-h`、`--version` / `-v`。

### 1. 在办公电脑启动 Server

让手机允许本机 USB 调试，确认 `adb devices -l` 列出目标手机。从网卡列表选测试环境可达的本机内网 IPv4，替换示例地址。防火墙只向受信测试机放行设备端口 9528，向管理机放行管理端口 9527，不开放 ADB 端口。

```sh
staff-device-server --list-interfaces
staff-device-server --host 192.168.1.100 --port 9528 --web-port 9527
```

保持 Server 运行，打开输出的 `Admin:` 或 `Remote admin:` 地址。首次登录用运行账号读取 `~/.staff-device/admin-password.txt`，已有密码继续有效。只向测试环境提供设备服务地址，不分享管理凭据。

### 2. 在测试环境启动 Client

把 `HOST` 换成上面的具体地址（设备端口非 9528 时用 `HOST:PORT`）。每个容器初始化时只启动一次，**先于 adb 或会启动 ADB 守护进程的工具**。以下二选一，无需其他共享开关：

```sh
# 独立授权
staff-device-client -d --server HOST

# 或申请加入权限组
staff-device-client -d --server HOST --group android-test
```

Client 的 ADB 入口只监听本机回环地址，默认 `127.0.0.1:5037`。请为它留出空闲端口，不要发布到容器外。端口占用时启动失败，**不会强停已有 ADB 或其他服务**。

**多个终端只启动一份 Client。** 普通共享用 Client 实现受控的 ADB 服务端入口，不是把办公电脑的 5037 暴露出去，也不修改 Shell 环境。原版 `adb` 默认找本机 5037，Client 在此返回获批的设备列表，按所选设备通过 Staff 通道请求办公电脑上的原版 ADB。只要 Client 持续运行、处于同一网络命名空间且没有另指 ADB 地址或端口，独立创建的终端、之前打开的终端和自动化进程都可直接使用，无须 `export`、重开终端或再申请一次。能访问该入口就共用授权，不能按终端或 Linux 账号隔离；不互信的使用者请分到网络和身份都独立的容器，不要使用宿主网络。

例如终端 A 执行上面的 `-d` 命令后退出，在网页核对身份并分配设备后，终端 B 执行 `adb devices -l`，终端 C 执行 `adb -s SERIAL shell echo ok`。若只有个别终端看不到设备，检查其 `ADB_SERVER_SOCKET`、`ANDROID_ADB_SERVER_ADDRESS`、`ANDROID_ADB_SERVER_PORT` 和工具自带的 `-H`、`-P` 等覆盖项。容器重启后由初始化流程再启动一次 Client；平台若随终端清理进程，应由容器进程管理器托管前台 Client。

如需改用空闲端口（例如 5038），Client 启动及 `status`、`logs`、`wait-ready`、`stop` 都加 `--adb-port 5038`，原版命令改用 `adb -P 5038 devices -l`、`adb -P 5038 -s SERIAL shell echo ok`。也可为 Client、adb 和测试工具统一设置 `ANDROID_ADB_SERVER_PORT`。无需修改办公电脑的 ADB 端口。

`-d`（`--daemon`）在本地启动成功后打印进程号、客户端指纹和日志路径，**不代表已经获批或手机已就绪**。容器有其他主进程且能保留后台进程时才用 `-d`；前台调试或由进程管理器托管时去掉它。

### 3. 核对指纹并使用设备

在「客户端」核对申请与客户端输出的完整 SHA256 指纹、组名及权限，再批准。不要只凭名称、组名或来源 IP 审批。回到同一测试环境，先查看分配和在线列表，再把 `SERIAL` 替换为 `adb devices -l` 第一列的真实序列号：

```sh
staff-device-client status --json
adb devices -l
adb -s SERIAL shell echo ok
staff-device-client wait-ready --device SERIAL --timeout 180
adb -s SERIAL shell pm path android
```

- `status` 的 `devices[].adb` 是当前 ADB 序列号，`devices[].id` 是分配记录的设备 ID。`adb devices -l` 只列出当前可用的已授权设备，`usb:` 等信息来自办公电脑，`transport_id` 只标识本地的一次连接，不是物理身份。共享模式不创建 USB 节点，手机仍信任办公电脑的调试密钥。
- 支持设备跟踪、选择、Shell、日志和文件同步等操作，不透传办公电脑的整个 ADB Server，不提供连接管理或停止宿主 ADB 的功能。共享 Fastboot 仍走[单独的 TCP 登记](#可选fastboot-故障恢复)。
- 设备掉线或被移除时关闭对应通道，不中断其他设备的会话。与 Server 断开后清空本地在线列表，重连后按最新分配恢复，不重放中断的命令。恢复依赖稳定、唯一的序列号，不能防止伪造。

### 共享模式下的端口转发

`adb forward` 只在 **Client 所在测试环境的 `127.0.0.1`** 监听，不在办公电脑上开端口。假设手机上的服务监听 TCP 8080，以下命令用 `tcp:0` 自动分配并打印本地端口。在测试环境访问 `127.0.0.1:PORT`，用完后把 `PORT` 换成实际端口移除转发。

```sh
adb -s SERIAL forward tcp:0 tcp:8080
adb forward --list
adb -s SERIAL forward --remove tcp:PORT
```

- 本地只支持 `tcp:0` 或 `tcp:PORT`。手机端仅支持 `tcp:PORT`、`localabstract:NAME`（1–107 位 ASCII 字母、数字或 `._-`）和 `jdwp:PID`。`PORT` 为 1–65535，`PID` 为 1–2147483647，均不加前导零。**不支持 `adb reverse`。**
- 只能重绑或移除当前设备的转发。用 `--no-rebind` 防止覆盖，`adb -s SERIAL forward --remove-all` 清除这台设备的全部转发。每个 Client 最多 128 条转发，每条最多 64 个并发连接。设备掉线、撤权或与 Server 断开时，相关监听和连接会关闭，重连后需重新创建。

### 客户端身份、日志与停止

Server 为每次连接生成随机挑战，Client 用 Ed25519 私钥签署挑战和接入请求。每个测试环境单独持久化私有、可写的 `STAFF_DEVICE_HOME`（默认 `~/.staff-device`）。**不要把密钥打进镜像或在多个容器之间共用身份卷**，持有私钥就能冒用身份。

保留 Server 设置和 `STAFF_DEVICE_HOME/client/*.key`，沿用相同的服务端主机名或 IP、服务端口、本地 ADB 端口和接入范围（独立共享、指定权限组或 USB 独占），即可复用原审批。只改 `--name` 不改变身份；改端口或组会使用另一身份。缺少密钥会生成新身份，损坏或不可读写时不会退回临时身份。未批准的申请约 5 分钟失效。

```sh
# 在同一环境用原账号执行，无需传服务器地址
staff-device-client logs
staff-device-client stop
```

`logs` 查看最近 50 行后台日志，文件在 `STAFF_DEVICE_HOME/client/client-<ADB端口>.log`，约 1 MiB 后轮转并保留上一份。`stop` 使用该目录下的私有停止凭据，也可对实际 Client 进程发送 `SIGTERM` 或按 Ctrl+C。正常退出会关闭本地入口、清理 Fastboot 登记并通知已连接的 Server 释放临时独占。**停止不删除密钥，也不撤销审批**；回收执行环境时请在管理页撤权。

## Linux USB 独占预览

**需要真实 USB 设备节点、独立调试身份或原生 Fastboot 时才选此模式。** Linux 办公电脑通过 USB/IP 交出本机手机的标准 ADB 或 Fastboot 接口，另一台 Linux 电脑接收并交给指定容器。不接管 MTP，不开启无线调试。普通共享仍是默认方式。原生 USB 有两种互斥的接收方式：支持的 Docker 宿主机可安装一次统一服务，既有 slot 环境仍可使用旧接收器。不要在同一台宿主机混用，也不会自动降级。

### 部署前检查

- 接收器会将对端数据交给 Linux 内核，只允许互信的隔离主机接入。不要对局域网开放 ADB 5037、裸 USB/IP 3240 或 Docker API。
- 按[本地包安装说明](#安装配套本地包)准备办公电脑和容器，容器内需有原版 `adb`（可用 `ADB_PATH` 指定），需要 Fastboot 时另备原版工具。不要让 Docker 宿主机的 ADB 抢占虚拟手机。升级前在维护窗口停服，私密备份 Server 设置目录，保留原安装包、启动参数和各环境的身份卷。

### 接收端宿主也要用 ADB 或 Fastboot 时

普通共享不导入 USB，不要求宿主禁用这些工具。**原生 USB 独占限制的是设备分配，不是把设备从宿主内核隐藏。** 宿主仅安装工具不会抢占，但后台 ADB 服务即使无人执行命令也可能先打开导入的接口；Fastboot 也可能列出导入设备。改端口或用 `-s` 指定目标不能隔离 USB。不要停止或重启现有 ADB 来解决竞争。不能控制宿主上哪些工具可访问导入节点时，请使用普通共享或专用接收环境。

隔离模拟中验证过一种由管理员配合的方案：先确认接收端 VHCI 控制器专用，按本次启动的实际总线识别对应的 `/dev/bus/usb/NNN`。只在宿主 **ADB 服务进程** 和 **每个 Fastboot 进程** 的私有挂载命名空间内，将对应目录设为空的只读视图（systemd `TemporaryFileSystem=`），不改全局 `/dev`、容器或 Staff 服务的视图。只隔离执行 `adb` 的终端不能影响已有的 ADB 服务。不能写死总线号，模块重载或编号变化后须重新核对；同一虚拟总线上的其他设备也会被隐藏。这不是产品自动配置，未受管的进程仍能访问，不能用作阻挡宿主管理员的安全边界。

### 一次性部署与日常接入

1. **办公电脑**：服务账号需有 USB 节点读写权限、Python 3.9+ 和支持单设备 `detach` / `attach` 的 ADB。先让手机授权本机，确认 `adb devices -l` 列出目标 USB 手机，`adb server-status` 显示 `usb_backend: LIBUSB`。`--usbip` 为新启动的 ADB 设置 `ADB_LIBUSB=1`，不会替换现有后端；若仍是 NATIVE，请在没有任务时由管理员切换。以下地址替换为办公电脑的内网 IPv4。

    ```sh
    staff-device-server --usbip --host 192.168.1.100
    ```

2. **Docker 宿主机 · 统一服务**：仅限受信任的专用 Linux x86-64 主机，需 `vhci_hcd`、systemd 与 cgroup v2。按[宿主服务说明](usb-host/README.md)核对支持范围、安装来源和校验和。在同批源码中先执行 `(cd usb-host && go mod download)` 准备依赖，再用 `make -C usb-host package` 生成 `usb-host/dist/staff-device-usb-linux-amd64/`（或使用已核验的同批宿主服务包）。**执行脚本前，由管理员将已核验的完整七文件目录复制到受保护路径，目录和文件归 root 所有、组和其他用户不可写、无链接。不要直接在普通用户的构建目录中运行 sudo。** 宿主机只安装一次，不用安装 Node、Client 或为每个环境建 slot。在该受保护目录内执行：

    ```sh
    sha256sum -c SHA256SUMS
    sudo ./install.sh install --server 192.168.1.100:9528 --trust-isolated-network
    sudo ./install.sh start
    sudo ./install.sh status
    ```

3. **已运行或新建的容器**：同一个容器只运行一个 USB Client，先留空本地 ADB 端口。无需 USB 挂载、设备规则、特权、Docker socket 或重建容器。容器内执行：

    ```sh
    staff-device-client -d --usb-host --server 192.168.1.100:9528
    ```

    也可设置 `STAFF_DEVICE_USB_HOST=1` 替代 `--usb-host`，不与 `--usbip`、`STAFF_DEVICE_USBIP=1` 或权限组混用。上游地址（含端口）必须与宿主服务配置一致，域名与 IP 不互换。Client 只连接本容器 `/dev/.staff-device-usb`，上游由宿主机连接。Client 管理自己的原版回环 ADB，端口被占用时不会替换其他服务。先检查宿主服务状态、容器配置、`/proc` 可读性和空闲端口，再检查授权。管理页「客户端」可选择「USB 独占 · 统一宿主服务」生成命令；该选项只说明 Server 启用了导出，不代表宿主机已安装或容器受支持。

    **预览限制**：以 Linux 6.8、systemd 255、Docker 29.1.3 的已识别默认设备策略为基线。要求独立 PID/挂载命名空间、私有 `/dev`，UID/GID 0 默认能力，或 UID/GID 1000、移除全部能力并启用 `no-new-privileges`。不支持任意用户、rootless、用户命名空间映射、自定义设备策略等。宿主服务以 root 运行，核验进程和设备策略后在容器私有 `/dev` 建立指定设备节点，临时调整该容器运行中的设备访问规则。它不是无权限方案；请勿在不互信的租户间使用。

### 旧 slot 预览（替代步骤 2、3）

1. **旧式 Docker 宿主机**：还需 Node.js 24+ 和同一份 Client，均应由管理员安装在普通用户不可写的位置。安装匹配内核的 `vhci_hcd` 模块、`usbip` 和 `mknod`，不要运行会抢占虚拟手机的 ADB 服务。以 root 为每个工作环境运行一个接收器，固定上游地址、独立 slot 及对应的非 root UID。用系统服务管理器托管 Server 和接收器这两个前台进程；开机先加载模块，等接收器输出 `USB receiver ready` 再启动对应容器。

    ```sh
    sudo modprobe vhci_hcd
    sudo staff-device-client usb-receiver --server 192.168.1.100 --slot lab1 --uid 1000
    ```

2. **旧式容器模板**：接收器创建 `/dev/staff-device/lab1`，只将这个目录只读挂入容器。下列为 `docker run` 附加参数。示例用户 UID 1000，两个卷的根目录须预先设置为仅该用户可读写（目录权限 `0700`）。每个工作环境更换 slot 和两个卷名。不要挂整个宿主 USB 目录或 Docker socket，不给容器特权或创建设备节点的能力。这些附加参数只用于旧式接收器，不要用于统一宿主服务。

    ```sh
    --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
    --device-cgroup-rule='c 189:* rw' \
    --mount type=bind,src=/dev/staff-device/lab1,dst=/dev/bus/usb,readonly \
    -e HOME=/home/lab -e ADB_LIBUSB=0 -e STAFF_DEVICE_USBIP=1 \
    -v lab1-staff:/home/lab/.staff-device -v lab1-adb:/home/lab/.android
    ```

3. **旧式容器内只启动一次**：使用独立、初始无设备的 ADB（从 `PATH` 查找 `adb`，也可指定 `ADB_PATH`），`--server` 与接收器一致，不指定手机。未设置 `STAFF_DEVICE_USBIP=1` 时显式加 `--usbip`。不支持 `--group`。

    ```sh
    staff-device-client -d --server 192.168.1.100
    ```

### 两种方式都需要审批和独立身份

**管理页分配**：在「客户端」核对指纹，选择手机并点击「允许 USB 独占」。首次连接还需在手机上核对并批准容器的独立 ADB 调试密钥。`.staff-device` 保存客户端审批身份（与共享模式分开），`.android` 保存 ADB 身份。免 USB 预配置不等于免身份持久化：要在重建后保留授权，请为这两个目录准备各环境独立、私有、可写的持久存储，沿用原服务器地址和 ADB 端口。两种 USB 方式沿用同一 USB 身份，不复制宿主私钥，不与其他环境共用身份。后台启动成功不等于获批或就绪。

之后在管理页直接增减手机，不用重建容器。**「清空设备」保留审批，「撤销身份」才删除授权。** 一台手机只能分给一个 USB 客户端；开始 USB 独占时，Server 会中断这台手机已有的网页操作，包括通过同机 TCP 连接发起的操作。已送达手机的命令无法撤回，归还后请核对实际设置。在线独占期间，同一硬件的普通共享、网页投屏、终端和控制不可用。卡片显示占用者、模式和容器上报的挂载、调试授权及就绪状态；「异常」可筛选未授权、容器 ADB 异常和归还告警。

**权限边界**：容器得到完整 ADB 接口，不过滤切换引导模式等 ADB 请求。Fastboot 需单独勾选「另允许 Fastboot 查询和重启」，仅允许 `getvar`、`reboot` 和 `reboot-bootloader`，无厂商扩展、刷写或解锁。模式序列号不同时，先按下方「多模式身份」核验；不按型号、插口、IP 或 `transport_id` 推断身份。

### 验收与恢复

在容器内检查，`DEVICE_ID` 取自 `status` 的 `devices[].id`，`SERIAL` 为同一设备的真实 Android USB 序列号（挂载后对应 `adb` 字段）。多设备始终指定目标，重启或等待重新挂载时建议用设备 ID。

```sh
staff-device-client status --json
adb devices -l
staff-device-client wait-ready --device DEVICE_ID --timeout 180 --json
adb -s SERIAL shell getprop ro.serialno
adb -s SERIAL shell echo ok
adb -s SERIAL shell pm path android
```

- **Android**：应看到真实序列号、`device` 和 `usb:`。确认 `ready: true`、序列号一致、Shell 返回 `ok`、包管理器返回 `package:` 路径。挂载不代表授权；`unauthorized` 要核对手机提示，`locked` 可能需要首次解锁。
- **撤权或断网时的授权弹窗**：部分手机仍会保留先前的 USB 调试请求。不要批准旧请求；取消后，只核对本次连接新出现的完整指纹。
- **动态增减**：让另一台手机保持同一个持续 Shell，移除目标，核对下方办公电脑归还结果后重新分配。目标应在原容器恢复，另一台的原会话应持续可用。清空最后一台后重新分配不应重新申请身份。
- **重启或断网**：按[验证重启](#自动化查询和等待)步骤确认启动 ID 已改变，再复查 Shell 和包管理器。仅断网时恢复网络后使用普通 `wait-ready`，不要求启动 ID 改变。
- **Fastboot（可选）**：仅在已确认机型支持标准 Fastboot 且能安全退出时验证。用 `fastboot devices` 核对当前模式的 USB 序列号，执行 `fastboot -s BOOT_SERIAL getvar product`，不做 TCP 登记。`wait-ready` 判断的是 Android，不是 Fastboot。

恢复时按最新审批、原序列号和硬件档案核验，**不会重放中断的业务命令**。新保存的 USB 分配在 Server 重启后保留 `wait-ready` 所用的设备 ID。缺少可用 USB 接口、身份冲突或未授权时继续等待。

- **单台数据通道卡住**：容器已挂载但 ADB 尚未识别设备（`offline`，包括首次连接），且该设备的 USB/IP 通道连续至少 25 秒没有收发，Server 只断开该设备的旧连接，等待重新挂载。若容器已识别设备但 Shell 无响应（`waiting`），静默阈值为 15 秒。正常空闲、仍有流量、等待手机确认授权（`unauthorized`）或 Fastboot 不触发。
- **ADB 写入中断**：只在收齐一个标准 ADB 包后才开始向手机写入。包头和中间分片的 USB 回执只表示已缓存，不能作为命令执行成功的依据。接收中的帧或分片约 5 秒无进展、相关请求取消或连接断开时，丢弃半包，结束该设备的导出，不补写、不重放。若某个业务分片与新 ADB 连接包头无法区分，也会断开，避免拼接新旧连接。已开始写入的完整包只做有时限的本地收尾，不再接收下一条命令。此保护不处理 Fastboot。
- **办公电脑 ADB 漏枚举**：仅对已分配、在线且未暂停的 USB 客户端，Server 可按 Linux 当前 USB 信息、原序列号及已登记别名接回唯一空闲的 ADB 接口。须能查询办公电脑 ADB，且接管前后均没有相关记录（包括 `detached`）。不抢占、不替手机确认授权。此路径只释放自己接管的接口，不能保证办公电脑 ADB 随即重新发现它。
- **后台进程退出**：仅 USB `-d` 有监护，输出的 PID 属于工作进程。成功启动后异常退出，等待 2 秒再启动，60 秒内最多重启 3 次。`stop`（包括等待重启期间）、主动退出、收到撤权、启动失败不会触发重启。统一服务下，Client 还会单独监护自己启动的 ADB；宿主服务由 systemd 限频重启。首次启动请先确认服务和上游可用。已启动的 Client 会等待宿主服务重新上线，不用逐容器重启。监护进程、旧接收器或容器退出仍需外部启动。前台模式由进程管理器负责。

### 归还与回退

1. **先归还**。仅移除一台时在管理页取消该设备分配，不要停整个 Client。退出整个环境时先结束任务，在容器用原账号执行 `staff-device-client stop`，并停用对应的自动启动项。若需保留审批但避免下次自动接回，可先「清空设备」。不要删除两个身份卷。
2. **在办公电脑确认**。对返回 Android 的手机执行 `adb devices -l`、`adb -s SERIAL shell getprop ro.serialno` 和 `adb -s SERIAL shell echo ok`，核对原机、`device` 和 `ok`，且管理页无归还告警。`stop` 或 `attach` 返回成功本身不算归还完成。若仍在 Fastboot，先核对该模式的序列号，不能用 Android Shell 判断。
3. **停用接收端**。统一服务日常不需要随某个 Client 停止。维护时先停所有 USB Client 并确认归还，再在宿主服务包目录执行 `sudo ./install.sh stop`、`sudo ./install.sh status`，核对已停止、清理句柄为零且无遗留记录。升级或卸载分别用 `sudo ./install.sh upgrade` 或 `sudo ./install.sh uninstall`。异常时保留原服务、句柄和清理记录，不手动删除或重置。只有旧 slot 方式才需确认 `sudo find /dev/staff-device/lab1 -type c` 无遗留设备节点后，以正常停止信号结束该 slot 的接收器。不操作其他 slot、VHCI 端口或全局 ADB。接收器曾被强杀时，先停相关容器，重启相同 slot 的接收器清理旧节点，再检查。
4. **恢复共享**。独占结束后，Server 等待导出器退出，再用本机 ADB 对归还的 Android USB 连接重新核验 Shell。在此之前，即使 `adb devices` 已显示 `device`，也不会把这条连接发布给共享客户端或开放网页操作。核验通过后按当前审批恢复；原有的 Shell 和 `forward` 不会续用，请重新打开，使用 `-t` 时重新查询编号。这不要求 Android 已达到 `ready`，也不影响已核实、单独获准的 Fastboot。其他手机继续共享；如需彻底关闭 USB 功能，等所有 USB 设备归还，安排维护窗口去掉 Server 的 `--usbip` 再重启。在普通测试环境中不传 `--usb-host` 或 `--usbip`，取消设置 `STAFF_DEVICE_USB_HOST` 和 `STAFF_DEVICE_USBIP`，选空闲的本地 ADB 端口，按快速开始恢复共享并核对序列号和 Shell。USB 审批不会变成共享审批。
5. **如必须降版**，先停服、另存当前配置。用旧版匹配且经核验的备份在独立目录验证，复核授权、撤权及设备映射后再切换。不要让旧版直接改写包含 USB 授权或已清空设备的独立共享审批的新配置，不要恢复过期的管理会话。

**卸载不卸模块。** Server 管理页「常用命令 → Docker 宿主机」只提供本地操作指引，不远程执行。统一宿主服务只有一种卸载方式；`./install.sh uninstall` 不删除运行记录、身份或审批，也不移除内核模块。服务启动时按需加载或复用 `vhci_hcd`，不额外写入开机加载配置。卸载后仍有虚拟根集线器并不表示手机还在连接，通常无需处理。

若确实需要释放模块，应先完成全部归还、停妥检查和正常卸载。管理员确认没有导入设备、没有其他业务需要该模块后，才可在宿主本机手动执行 `rmmod vhci_hcd`。`usbip_core` 可能还被其他 USB/IP 服务使用，只有另外核实不再需要它时才单独执行 `rmmod usbip_core`。不确定、正在使用或任一步报错时请保留模块，不强制移除。

**归还异常**：导出器在释放 ADB 接口前取消旧请求，限时只读清理可能残留的回复；不向手机写命令，也不对 Fastboot 做此处理。对主动交出的 ADB 设备，释放接口并关闭句柄后，仅在原 USB 枚举和原 transport 仍匹配时尝试接回。连续两次确认 `detached` 且接口空闲后才 `attach`，约 6 秒内核对实际 Shell。只有首次 `attach` 返回成功但仍未上线、且再次满足上述条件时，才在至少 2 秒后重试一次；命令报错或超时后只核验，不重发。拔出或重新枚举则停止操作旧连接。仅在本机 ADB 重新列出唯一、身份匹配且有明确 `usb:` 来源的在线设备，并且本次连接的 Shell 有响应后，才清除归还告警。USB 路径只用于核对当次连接，换插口后仍按原设备身份重新核验；进入 Fastboot 或重新挂载本身不算 Android 已归还。

管理页显示「正在归还」时先等待。独占期间，办公电脑 ADB 暂时显示原连接 `detached` 属于正常现象。若独占结束后仍显示「本机 ADB 已分离」，或原序列号及已登记别名出现多条记录（例如 `device` 与 `detached` 同时存在），该设备不会自动重新分配给客户端；请先核对并排除残留连接，已有审批不变。若提示接口已占用，不能推断占用者；若空闲仍为 `detached` 或未确认，检查目标手机的 USB 连接、权限和调试授权。不要强占接口、执行 `adb reconnect` 或重启全局 ADB：实验中单设备 `reconnect` 也曾导致宿主 ADB 退出并中断其他手机。

若显示「物理 USB 写入未确认」，可能是本机写入手机时出错、超时，或 Server / 导出器异常结束，无法确认最后一次写入。手机可能还在等待旧包的剩余内容。导出器发现写入未完成时不会自动 `attach`。请先检查该手机的 USB 连接，重新枚举后按上面的步骤确认本机 Shell，再继续分配。

Server 在导出 Android USB 前，会在自己的配置目录创建一个空的 `usb-<设备标识摘要>.pending` 文件，正常结束后删除。若中断记录仍在，用同一个 `--home` 重启后，即使不再启用 `--usbip`，也要重新核验这台手机的本机 USB Shell 才恢复该连接的共享和网页操作；不会从无 ADB 记录的空闲接口直接接管。此记录不是审批，不包含客户端身份，不会恢复已撤销的分配。

无法创建记录时，本次导出不会启动。若显示「无法清除 USB 交接记录」，请检查配置目录和写入权限。Server 会在本机 USB Shell 核验通过后重试清除，成功前不开放这条 Android 连接。请勿手动删除记录，或让多个 Server 同时使用同一配置目录。

### 预览版验证范围

**统一宿主服务（限定预览）**：在隔离无盘 KVM 中用同批候选和模拟手机验证。接收侧使用真实 Linux 6.8.0-138-generic、systemd 255、Docker 29.1.3、VHCI 和原版 Platform Tools 37.0.3。两个既有普通容器无需增加 USB 配置即可独立接入。覆盖清空与改派、单设备断流与另一设备持续 Shell、ADB 与工作进程退出、宿主服务排空和异常重启、Android 与单独授权的 Fastboot 往返、设备号后续自然复用。部分容灾和复用场景用签名模拟上游；双来宾联调用正式 Server 和导出器、隔离的办公端 ADB。模拟手机不执行真实指令。

双来宾联调在接收端预载 VHCI，替换了 unit 的模块加载预检。另在独立来宾用原安装脚本和未改动的 unit，验证实际加载模块、启停、同包升级、卸载和异常残留保护；也在已有两个容器的来宾中串联验证安装、双活、恢复和卸载。共存实验中，未隔离的宿主 ADB 曾抢先获得手机；对实验工具单独隔离后容器正常接入，宿主模拟器 ADB 通道保持，隔离外的 Fastboot 仍能枚举该设备。未验证完整模拟器、跨版本迁移、任意宿主配置、真机或生产可用性。

**历史真机或独立实验**（不能代替上述统一服务的真机验收）：

- **连续三机测试**：接收端为独立内核 KVM 中的非特权 Docker。一次连续运行 30 分 6.8 秒，三星 SM-N9860 经历单设备数据断流、6 轮动态归还与重新分配、一次普通重启，均恢复到原容器。容器内华为和办公电脑上另一台三星的长 Shell 分别完成 3163、5619 次收发检查，没有重开。停止 Client 后三机 Shell 均可用，宿主 ADB 进程未变，归还告警为零。
- **单项验证**：三星已验证复用身份卷重建容器、容器 ADB 退出和手机重启叠加断网及客户端工作进程退出后的恢复。华为 CAZ-AL10（Android 7.0）已验证 Android → Bootloader → 原版 Fastboot 查询及重启 → 核对新启动 ID 并恢复 Shell。故障注入已验证一次无效 `attach` 的定向重试，以及中途断流后清理残留 ADB 回复再归还。
- **共享模式**：隔离模拟 ADB 回归覆盖 v2 审批、重连、组授权恢复和撤权；在同版本 Server 启用、关闭 `--usbip` 时，离线 USB 授权和清空后的身份均保留，普通共享可独立接入。此项不代表旧版配置兼容性测试。

**已知限制**：在独立 KVM 用模拟 USB 设备和原版 ADB 验证过：若在最终检查后、`attach` 前接口被其他进程占用，首次 `attach` 可能失败，后续即使返回成功，旧 `detached` 记录也可能在拔插后与新连接并存。连续检查可减少误碰，不能消除这个时间窗口或修复已残留的连接。两次真机故障也说明，旧节点消失或容器内 Shell 恢复不等于归还成功：

- 华为 CAZ-AL10 另一次 Fastboot 往返后，容器 Shell 已恢复，但归还时原 ADB 保留 `detached` 记录，接口空闲。
- 三星 SM-N9860 的 USB 数据下行静默后，旧节点已撤掉，原 ADB 仍为 `detached`，接口被占用，未能重新挂载。

两次真机故障的具体原因尚未确认。独立双 KVM 使用原版 ADB 和两台模拟手机复现过另一主机的连接请求被当成旧包内容的情况；增加整包缓存后，在相同模拟下数据下行静默、控制下行静默、两条通道双向静默和主动断流均已恢复，不能据此认定真机问题已解决。华为在单独的原版单设备 ADB 进程下也通过这四种断流和数据比对，归还到了该进程，不代表原 ADB 的旧记录已清除。未验证真机 Fastbootd 或跨物理主机多日稳定性。

## 从源码运行与打包

在接手机的电脑上，进入有 `package.json` 的项目根目录。已经装好依赖、构建完成的副本只需 `npm start`。全新源码使用 Node.js 24 和 npm，第一次先执行：

```sh
npm ci
npm run build
npm start
```

打开终端输出的 `Admin:` 地址，输入管理密码，等待 USB 设备出现。手机首次接入需要允许调试。点击设备上的「只读投屏」即可验证实时画面，不需要 Docker 或 Client。不要把管理密码发给别人。关闭浏览器不停止服务；回到终端按 Ctrl+C 才会停止。再次运行只需 `npm start`。

构建后也可用 `node packages/client/dist/main.js` 加相同的 Client 参数。要分发本地包，在已执行 `npm ci` 的同一份源码根目录运行以下命令（`npm pack` 会构建对应工作区）。保留两个包和校验清单，通过可信渠道单独核对清单来源。

```sh
npm pack -w packages/server
npm pack -w packages/client
sha256sum staff-device-server-0.2.8.tgz staff-device-client-0.2.3.tgz > SHA256SUMS
```

使用统一服务时还要保留同批[宿主服务包及清单](usb-host/README.md#从源码生成离线交付目录)。此包单独构建，不包含在两个 npm 包内。

### 工具发现与一次性设置

- 服务端启动时打印实际使用的路径。默认从 `PATH`、Android SDK 的 `platform-tools` 目录（`ANDROID_HOME`、`ANDROID_SDK_ROOT`、用户默认 SDK 路径）查找 ADB 和 Fastboot，也在 ADB 同目录找 Fastboot。Windows 需 USB 驱动，Linux 需设备访问权限。缺少工具不会阻止管理页启动。
- Server 包已内置管理页面和官方 `scrcpy-server-v3.3.3`，不需要安装桌面版 scrcpy、Java 或 Next.js。指定文件路径时仅使用通过固定 SHA256 校验的文件。自动模式优先使用内置文件，再检查个人设置目录、`tools`、`PATH` 和 Linux 常用安装目录；运行时不下载手机程序。
- 首次运行生成 `~/.staff-device/settings.json`（具体路径见启动日志）。通常不用编辑。未识别时填入对应文件的完整路径，保存后重启服务即可；空字符串表示自动查找。`fastboot` 或 `scrcpy` 可设为 `false` 禁用。优先级为命令行参数 > 环境变量 > 保存的配置 > 默认值。命令行只覆盖当前进程，不修改保存的设置。
- 支持 `--home`、`--host`、`--port`、`--web-port`、`--adb-port`、`--adb-path`、`--fastboot-path`、`--scrcpy-server-path`，分别对应 `STAFF_DEVICE_HOME`、`DEVICE_HOST`、`DEVICE_PORT`、`WEB_PORT`、`ANDROID_ADB_SERVER_PORT`、`ADB_PATH`、`FASTBOOT_PATH`、`SCRCPY_SERVER_PATH`。`--list-interfaces` 列出网卡与地址，不启动服务。

```json
{
    "adb": "",
    "fastboot": "",
    "scrcpy": "",
    "deviceHost": "127.0.0.1",
    "devicePort": 9528
}
```

### 在 WSL2 中共享 Windows 上的手机（Server 0.2.5 起）

在 WSL 中照常启动；如需监听所有 IPv4 网卡，先用防火墙限制访问来源：

```sh
staff-device-server --host 0.0.0.0
```

- 启动时分别查看 WSL 与 Windows 的 ADB 路径、版本和已有 ADB 服务的在线设备数。探测不会启动另一套 ADB。两边都有工具时，只有 Windows 有在线设备就选 Windows，否则优先 WSL；不会同时合并两个列表。若 Windows 的 ADB 服务尚未启动，可先用 Windows 的 `adb devices` 确认手机，或直接固定 Windows 来源。
- 「设置 → 工具设置」可重新检测、固定来源或恢复自动选择。切换系统后从 WSL 重启 **Staff Device Server** 生效，不必重启 ADB。也可临时指定 `--adb-path /mnt/c/platform-tools/adb.exe` 或 WSL 的 `adb` 绝对路径；命令行和环境变量优先，覆盖期间不能在页面修改。Fastboot 建议自动识别；手动路径需匹配运行系统。
- Windows 来源要求开启 WSL 互操作，WSL 能直接运行 Windows 的 `node.exe`（Node.js 24+），Windows 能访问 WSL 中的安装包及设置目录。由 Windows Node 运行同一份 Server，设备列表、Shell、投屏、桥接和网络监听都使用 Windows 侧，保留 WSL 下的 `~/.staff-device`（或 `--home`，须为私有目录，权限 `0700`）。不需要转发或开放 5037。
- 通过 `--list-interfaces` 检查所选系统的网卡地址，换系统时注意更新指定的 `--host`。Windows 模式使用 Windows 的内网地址和防火墙规则；`0.0.0.0` 不是客户端连接地址。仅共享给已核对指纹并批准的客户端。

### 监听地址与远程 ADB

远程管理跟随设备监听地址，没有独立开关。默认仅监听本机（`--host 127.0.0.1`）。需要持久设置时，在「设置 → 网络与移动访问」选择内网 IPv4 和设备端口，保存并重启 Server；也可以修改 `settings.json` 的 `deviceHost`、`devicePort`。`--host 0.0.0.0` 会监听全部 IPv4 网卡，包括公网和虚拟网卡；它不是客户端连接地址。请从「客户端 → 客户端接入信息」选择容器可达的具体地址。

远程 ADB 只登记明确授权、已完成调试配对、具有固定 IPv4:端口的端点。地址和首次核实的 `ro.serialno` 保存在本机 `remotes.json`。服务重启后按设置重连，只有核对原登记和硬件身份后才恢复转发。身份变化或不明时停止转发，若确实更换了手机，核实后先撤权、移除旧登记再重新添加。移除仅停止管理和自动重连，不会关闭共享主机的原版 ADB 连接。远端必须保持可达，手机重启后若不再监听，程序不能替它开启无线调试。

### 管理密码和远程登录

1. 管理页使用 HTTP 和 WebSocket（WS），默认端口 9527，不再提供 HTTPS 配置。本机访问 `http://127.0.0.1:9527`，远程访问例如 `http://192.168.1.100:9527`。**原远程 HTTPS 登录状态不会转到 HTTP，升级后需用原密码重新登录一次。**
2. 没有管理密码时首次启动会自动生成 8 位随机字母数字密码，日志只显示文件路径。Linux 上运行 `cat ~/.staff-device/admin-password.txt` 查看（自定义 `--home` 时使用对应目录）。仅在运行账号的私有目录中保存该文件，Windows 请限制目录访问权限。已有密码不会重置。可直接在本机或远程「设置 → 网络与移动访问」输入当前密码并修改为 8–128 个字符，保存后删除初始密码文件并撤销其他管理会话。编辑文本文件不能修改密码。
3. 普通登录限当前标签页，最长 8 小时。在个人电脑上勾选「记住登录」可保留 **90 天**，前台使用管理页时自动续期（每天最多更新一次），重启浏览器或 Server 不用重新登录。不同地址和端口分别登录。点击「退出登录」撤销当前会话。手机扫码配对仍为独立入口，不授予管理权限。

`admin.json` 保存加盐 scrypt 密码哈希和会话摘要，升级前请妥善备份设置目录。忘记密码时，主机管理员先停服，安全移走 `admin.json` 和可能存在的 `admin-password.txt`，再启动生成新密码。不要恢复旧会话文件。

### 权限组与共享访问

- **不传 `--group` 就是独立授权**。没有默认组，`--name` 只作显示（默认主机名）。同名不会自动入组。组名区分大小写，限 1–64 位 ASCII 字母、数字、点、下划线或短横线，首位须为字母或数字。组名不是凭据，每个新身份都要单独审批一次。
- 在「客户端」页，独立申请选好设备后点击「允许接入」。新组申请选好设备及可选的 USB Fastboot 权限后点击「批准并创建组」。已有组申请会列出成员及将继承的设备和 Fastboot 权限，核对后点击「批准并加入」。每个组或独立客户端最多选 32 台手机，同一手机只选一个入口。
- 独立客户端获批后可「更新分配」。**移除最后一台或「清空设备」仍保留审批**，以后可直接重新分配。要取消该身份的接入权限，请明确「撤权」。
- 进入独立的「权限组」页，可直接新建空组或指定设备和 Fastboot 权限，再复制带 `--group` 的启动命令。成员在线、离线状态和单独移除操作也在这里。预建组不会自动批准新身份。
- 「更新全组」同步修改所有成员的设备和基础 Fastboot 权限。「清空设备」保留组与成员；单独撤权只移除该成员，最后一名成员离开也不删除组；「删除组」同时撤销所有成员。离线客户端也可撤权。厂商扩展不随组共享。
- **设备默认共享**，不同组和独立客户端均可同时使用同一台手机。操作可能相互影响，同一 USB 设备上的 Fastboot 命令并发时可能返回忙。需隔离时，在设备「管理 → 访问权限」为已授权的在线实例确认「临时独占」。其他实例对该手机的现有通道会断开，其他手机不受影响。点击「解除独占」恢复共享。正常退出、失去该手机权限、连接租约到期或 Server 重启也会解除；短暂掉线可保留约两分钟。
- Server 在设置目录的 `access.json` 保存组、成员指纹和独立授权。重启后离线授权仍有效；修改多模式身份或移除已授权的远程登记前，须先移除相关授权，包括没有在线成员的组。请限制配置目录权限，停服后连同远程登记和设备档案一起安全备份。客户端私钥也须保密；怀疑泄露时先撤权。

### 屏幕控制、充电常亮与自动休眠

- 设备卡片可查看亮屏、锁屏和常亮状态（管理页在前台时定期采样，系统未提供的字段不显示）。点击「控制设备」自动唤醒手机，在画面上用鼠标或手指向上拖动即可上滑。只读投屏不会唤醒手机。
- 如需让接电的手机持续亮屏，点击「充电常亮」，也可筛选后选择「批量设置屏幕」。这是手机系统的持久设置，适用于 USB、有线电源和无线充电，拔线、手动熄屏和系统策略仍会影响实际状态。启用时会立即唤醒，不会不断强制点亮。请留意耗电、发热和屏幕老化。
- 设备卡片的「自动休眠」及「批量设置屏幕」可设置无操作时的休眠时间（15 秒至 24 小时，可自定义秒数），写入当前 Android 用户的 `system screen_off_timeout` 并读回核对。设置时间不唤醒手机，也不是永久常亮；厂商、省电或管理员策略仍可能限制亮屏时间。
- 两项都是持久设置，独立备份在 Server 的 `profiles.json`，按硬件身份恢复。移除登记或停用 Server 前，请在手机在线时分别点击「恢复原常亮设置」「恢复原休眠设置」。反复调整保留首次修改前的值；若手机设置已在别处变更，先核对冲突。休眠备份只对原 Android 用户有效，切换用户前请先恢复。批量操作按手机分别执行，同一手机仅勾选一个入口。**屏幕常亮和下方远程 ADB 连接保活相互独立。**

### 远程 ADB 连接保活

- 对于 **10 分钟空闲即断开的网络手机**，在设备「管理 → 远程 ADB 保活」开启「长期保活」，建议使用默认的 **180 秒**（可设为 30 至 86400 的整数秒）。也可筛选后点击「批量设置保活」，勾选并确认；未指定的设置保持原值。策略按登记地址保存在 `remotes.json`，移除登记一并清除。默认不开启长期保活，自动重连默认开启，两者相互独立。
- Server 在确认手机身份后单独发送轻量的 `echo ok` 请求，不向现有 Shell 写入。近期已有成功的桥接响应、视频流、自检或就绪探测时不重复发送。心跳错峰执行并限制并发，间隔是调度目标而非硬性保证。无需保持管理页或 Client 运行，但 Server 必须保持运行。「立即检测」只发一次请求；最近通信、检测耗时、在线时长和重连次数只统计本次进程。
- 远程设备上线时检测一次就绪状态。未分配时不再反复检查包管理器；分配时重新确认就绪，分配期间即使关闭保活仍会周期探测。暂停桥接不等于停止本机维护。离线时按自动重连设置决定是否退避重试，关闭不会主动断开宿主 ADB 已有连接。保活不能延长强制租期，也不能恢复已经结束的 Shell 会话。

## Web 工作台

以下投屏、控制和终端操作不适用于已交给 USB 独占客户端的手机。

- **设备管理**：按名称、备注、型号或各模式序列号搜索，筛选连接方式、在线及占用状态。Android 版本、电量在上线时读取。点击「管理」为已确认身份的手机保存名称和备注（保存在本机设置目录的 `profiles.json`，不依据 IP 匹配）、分配或撤销客户端权限。
- **查看和控制**：「只读投屏」不会向手机发送输入；「控制设备」在收到画面后支持单指点击、长按、滑动、鼠标、键盘及下方的安卓导航键。每台手机同时只允许一个网页控制窗口。**Server 0.2.6 起，网页和移动端控制、屏幕操作及网页终端不再自动暂停客户端或断开远程通道。** 人工输入和自动化操作仍可能互相影响，需要隔离时在「管理」中手动暂停远程访问，用完后手动恢复。
- **投屏条件**：本机优先使用 WebCodecs，远程浏览器没有 WebCodecs 时改用 H.264 Baseline 软件解码。投屏会向设备临时推送并运行 scrcpy-server；不要在禁止临时程序的设备上使用。键盘仅支持基础功能键和可打印 ASCII。手动暂停远程访问不会停止手机里已运行的测试；关闭页面不会撤权或解除手动暂停。
- **ADB 终端**：管理员在在线手机卡片测试 `getprop ro.product.model` 等命令，可带 `adb shell` 前缀。使用选定手机的 Android Shell v2，不运行宿主机 Shell。每次独立执行，输出上限 256 KiB、超时 30 秒，支持停止、复制、清空和最近 20 条内存历史。停止请求只关闭本次命令的通道，不能保证手机上的程序停止。
- **客户端**：复制接入命令、审批新身份，管理独立授权。组成员和设备权限在「权限组」页管理。在线客户端被撤权后需要重新启动 Client 才能再次申请。
- **常用命令**：复制 Docker 初始化、前台调试、状态、日志、等待就绪、停止、ADB 和 PM2 命令，不会自动执行。「客户端」「权限组」「常用命令」默认使用已安装的 Client CLI，启动时默认加 `-d`。也可勾选离线运行，使用当前目录中已校验的同批 Client 包。
- **活动记录**：仅保留本次进程内最近 100 条状态变化和控制事件，不记录投屏画面或输入内容。
- **设置**：查看工具路径和版本，重新检测已保存配置，选择自动识别、手动指定可信工具的绝对路径，或禁用 Fastboot / 投屏。点击「保存并应用」后生效，跨系统切换 ADB 需重启 Server。明确禁用 Fastboot 会清除包括组权限在内的 Fastboot 授权，启用后需重新批准。仅暂时找不到工具时停止提供 Fastboot，但不删除已保存的权限。工具路径指向运行服务端的电脑，启动参数或环境变量覆盖的字段不可在页面修改。新增 PATH 项仍需重启进程以继承环境。

### 手机和平板访问（可选）

1. 本机打开「设置 → 网络与移动访问」，选择本机内网 IPv4 和独立端口（默认 9529，使用 HTTP 和 WS）。`127.0.0.1` 仅用于本机验证。手动开启后仅在可信内网放行该端口；不要将管理端口开放给仅需投屏的设备。服务重启不会自动开启此入口。
2. 选择一台在线设备，默认只读，控制需另行勾选。二维码由本机生成，任何持码人均能领取该权限，勿转发。邀请两分钟有效，限用一次；重新生成会使上一张未领取的码失效。移动浏览器只可查看这台设备及使用已批准的投屏功能，不能管理客户端、工具、网络或其他手机。
3. 配对会话保存在浏览器当前标签页，最长 8 小时，可在本机逐一撤销或关闭入口全部撤销，已建立的投屏也会中断。移动控制和本机控制使用同一把控制锁。浏览器自检只检查 H.264 解码和画布可用性，不保证每款设备都能正常编码或允许输入注入。

## 重启恢复和只读自检

- **ADB 在线不等于可以开始测试**。重新枚举后，Server 核对身份，按序列号恢复共享或重新挂载独占 USB。`adb wait-for-device` 只等到设备可见。请查看 Web 卡片或 `status` 中的 Android 就绪状态：`waiting` 等待 Shell、`booting` 等待 `sys.boot_completed=1`、`package` 等待包管理器、`locked` 等待当前用户首次解锁、`unconfirmed` 无法确认解锁状态、`ready` 基础就绪。就绪前仍可用已授权的 ADB 诊断。状态为周期采样，不代表屏幕未锁或目标应用已恢复。
- 本机「管理 → 只读自检」只检查当前模式。Android 检查上述四项，另查询 `/system/bin/sh` 文件属性和 `logcat -g` 缓冲区信息，不读取日志正文；Fastboot 查询 `product` 与 `is-userspace`。切换设备连接后清除旧结果。自检不切换模式、不代替刷机工具或应用测试。
- 普通重启后若手机保留对应 ADB 授权，可自动重连；出现 `unauthorized` 需在手机上确认，首次解锁也可能需人工完成。设备离线时不会自行重启、解锁或重试中断的业务命令。

### 自动化查询和等待

在同一测试环境执行，不传服务器地址。`status` 列出分配，查询成功不代表就绪。已批准的在线客户端清空设备后，`staff-device-client status --json` 返回 `{"state":"approved","ready":false,"devices":[],"error":null}`。本环境其他用户也可能读到这些元数据。

- 多设备时 `wait-ready` 必须用 `--device` 选定一台。可用完整 `devices[].id`、唯一的 ID 前缀（至少 8 位）或当前 `devices[].adb` 序列号（区分大小写）。离线时序列号字段可能为空，优先用 ID。共享模式下 Server 重启后设备 ID 可能变化，请重新查询。
- `status` 和 `wait-ready` 检查本地 ADB 列表，共享模式还会通过当前设备通道执行只读 `echo ok`。`wait-ready` 要求已批准、在线、ADB 可用且 Android 报告 `ready`，超时、目标不唯一或参数错误返回非零。完整字段见 [Client 文档](packages/client/README.md)。
- **验证重启**：替换下方的 `DEVICE_ID` 和对应的 `SERIAL`，先记录非空的 `devices[0].bootId`。确认可中断任务后只重启一次，把旧值填入 `OLD_BOOT_ID`。加 `--after-boot` 必须观察到不同的启动 ID，手机不提供时会超时；不加可能读到重启前的就绪状态。

```sh
staff-device-client status --device DEVICE_ID --json
adb -s SERIAL reboot
staff-device-client wait-ready --device DEVICE_ID --after-boot OLD_BOOT_ID --timeout 180 --json
```

## 可选：Fastboot 故障恢复

服务端找到 Fastboot 后自动枚举，但不会自动授权。共享模式需安装支持网络设备登记的 Platform Tools；Client 默认通过 PATH 查找 `fastboot`，也可以单独设置 `FASTBOOT_PATH`。

- 在本机管理页选中 USB 设备，另勾选「另允许 Fastboot 查询和重启」，再批准或更新分配。授权包含该设备返回 Android 后的 ADB 访问。远程 ADB 地址不提供 Fastboot。
- 默认按相同且唯一的 USB 序列号识别。不同序列号需事先在受控条件下核对，**不按插口、型号或 IP 猜测**。USB ADB 在线时，结束控制并撤销分配，在「管理 → 多模式身份」填入 Bootloader、Fastbootd 各自的序列号（空白沿用 Android 序列号），确认登记后再分配。已登记设备的稳定 ID、名称、备注和映射保留在 `profiles.json`，与客户端授权分别保存。解除关联后只保留名称和备注。
- 两个引导序列号不同的档案，还需 `getvar is-userspace` 返回匹配的 `no`（Bootloader）或 `yes`（Fastbootd）。无法确认时保持核验，不开放通道。两者相同时仅按登记的唯一引导序列号匹配。未登记的其他序列号不会继承分配；序列号重复、模式不符或同档案多个模式同时出现时停止转发。此机制不能识别伪造或填错的唯一序列号。
- **未确认机型支持标准 Fastboot 且可远程退出前，不要远程切入引导模式。** 厂商 Download Mode 等私有模式不在支持范围内。
- **仅共享模式**：设备进入该模式后，Client 用原版 `fastboot connect` 登记独立回环端口。通过 `fastboot devices` 核对目标和实际端口 `PORT`，再用 `fastboot -s tcp:127.0.0.1:PORT getvar product` 查询。支持 `getvar`（含 `all`）、`reboot`、`reboot bootloader`，不开放下载、刷写、擦除或解锁，厂商诊断命令需额外审批。原版 ADB 的 `reboot bootloader` 和 `reboot fastboot` 服务也只对该授权开放；这不限制已授权 ADB Shell 本身能执行的操作。
- 测试脚本应检查 `FAILED` 和返回值，不应只看退出码，也不要自动重放重启。仅共享模式使用 TCP 登记，退出 Fastboot、暂停或撤权时客户端移除自己登记的地址；异常强制退出后若有遗留，核对后仅对那个地址执行 `fastboot disconnect tcp:127.0.0.1:PORT`。Fastboot 登记跟随客户端用户目录，不随 ADB 端口隔离，务必使用独立执行环境。

## 可选：厂商协议扩展（仅共享模式）

在「管理 → 厂商扩展」为**当前在线客户端和指定设备**逐条登记完整协议请求。扩展权限仅限该客户端的当前连接租约，其他组员不继承，正常退出、租约到期或 Server 重启后需重新批准。每类最多 16 条，区分大小写，无通配符。只批准已向厂商确认用途的请求；名称过滤不能保证命令只读。授权 ADB 服务也允许在该服务连接中双向传输数据，不检查其私有负载。

- ADB：允许 `vendor`、`odm`、`oem` 命名空间的设备服务，例如 `vendor:status`，不开放 `host:`。普通 `adb shell` 中运行的厂商程序不属于此项；批准 ADB 本身已包含 Shell 操作权限。
- Fastboot：先批准基础 Fastboot 权限，再按需批准 `oem `、`odm:`、`vendor:` 开头的诊断请求，例如 `oem get-version`。仅这些扩展经服务端可选的 `usb` 模块访问标准 Fastboot bulk 接口，支持 `INFO`、`TEXT`、`OKAY`、`FAIL` 响应，不支持 `DATA` 阶段、私有 USB 协议或任意透传。基础查询、重启仍使用宿主机 Fastboot 工具，不依赖此模块。模块加载成功不代表系统驱动或 USB 权限允许访问。
- 修改或清除扩展会断开受影响的协议通道，包括其上的普通会话；基础权限仍在时可重连。撤销设备分配会清除对应扩展；撤销基础 Fastboot 权限或禁用工具也会清除 Fastboot 扩展，重新启用不会恢复。已发给设备的请求不能撤回。

共享模式既有验证范围：Android 真机验证过普通 ADB 重启恢复和 Android 只读自检。Bootloader/Fastbootd 往返及厂商请求使用原版工具和模拟设备验证，不能据此认定真实 USB 引导模式、Windows 驱动或某厂商定制版工具兼容。

## 开发和发布

根包私有。`server/` 和 `packages/client/src/` 为两个入口，`shared/` 由构建脚本分别打入两个包。`packages/server` 还包含 `web/` 的 Next.js 静态导出和 scrcpy-server。只构建单端可执行 `npm run build:server` 或 `npm run build:client`。Server 构建时优先使用仓库内 `tools/scrcpy-server-v3.3.3`，否则从官方 GitHub Release 获取，校验不符则构建失败。内网构建可事先准备该文件。构建产物、用户配置和私钥不提交。

两个包独立管理版本，不要求软件版本号一致。更改设备协议时需验证兼容性。

- 分支和 PR 在 Ubuntu、Windows 上检查类型、格式、实际 npm 包文件、仓库外的 npx 启动，并在隔离环境中用打包后的程序验证 Web、内置投屏文件、审批、断线重连、组授权恢复和撤权，不连接真机。普通提交不发布。
- 独立的 `usb-host/` 在 Linux 另做 Go 格式、模块验证、静态检查、离线打包和 CLI 检查，不在 CI 加载内核模块或启动宿主服务。它不随 npm 标签发布。
- 两个包在 npm 的 Trusted Publisher 中分别授权 `ChineseAStar/staff-device-bridge` 的 `publish-server.yml`（环境 `npm-server`）和 `publish-client.yml`（环境 `npm-client`）。两者都要允许 `npm publish`，仅允许暂存不足以直接发版。无需长期 npm Token 或单独的 `npm dist-tag` 权限。限制发布标签的创建权限，发布环境不设人工审批。
- 发布前同步目标工作区版本、锁文件和示例。只给 `codex-cloud` 已包含的提交打对应版本标签：`server-vX.Y.Z` 或 `client-vX.Y.Z` 走 `latest`，带 `-beta.N` 后缀走 `beta`。**推送标签即触发公开发布**：标签和双平台验证通过后，工作流通过 OIDC 直接发布已验证的 Ubuntu 安装包，并核对 npm 公开版本的完整性。无需再到 npm 点击审批。若发布后的核对失败，先检查公开版本，不要重复发布。

## 许可

本项目使用 Apache-2.0，见 [LICENSE](LICENSE)。内置的官方 scrcpy-server 未经修改，版权及许可见 [scrcpy-LICENSE.txt](packages/server/scrcpy-LICENSE.txt)。Web 所用第三方组件的许可随 Server 包分发。
