# Staff Device Bridge

将办公电脑上已授权的 Android 设备接入远程 Docker、开发或自动化测试环境。使用原版 ADB 和 Fastboot，默认共享模式不需要将 USB 或整台电脑的 ADB Server 暴露给客户端。服务端提供 Web 控制台、独立投屏、设备分配和重启就绪检测。一个客户端进程只为批准的设备创建本地入口。

## 快速开始

以下命令用于**普通共享**。要用原版 `adb` 按真实序列号访问共享手机，请看「序列号共享预览」；需要原生 USB 节点请看「Linux USB 独占预览」。两项预览均需同一批已校验的本地包，不用 `@latest`。

**仅限可信、隔离的网络，绝不直接暴露到公网。** 设备连接、管理页和手机投屏均不验证服务器身份，也不提供传输加密。管理密码、令牌、设备命令和投屏内容都可能在传输途中被查看或篡改。

**协议 v2 要求 Server 0.2.3+ 和 Client 0.2.1+。** 设备协议 v2 使用 TCP（默认端口 9528），与 v1 不兼容。两端不再使用 TLS 或证书，已移除客户端的 `--pin` 和服务端的 `--show-pin`。程序不会自动读取、迁移或删除旧证书文件或 `.pin` 文件。保留原客户端私钥和服务端配置即可沿用已有权限和管理密码。

两端需要 Node.js 24+ 和 Android Platform Tools。请先核实 npm 上的发布者和版本。**未发布时使用下方本地包或源码，不要安装未验证的同名包。** 首次使用 Server 时 npm 需能获取运行依赖。

```sh
# 接手机的电脑（Windows / Ubuntu）：从列表选择 Docker 可达的本机 IPv4
npx -y staff-device-server@latest --list-interfaces
npx -y staff-device-server@latest --host 192.168.1.100 --port 9528 --web-port 9527

# 独立测试环境：替换为实际地址；默认端口 9528 可省略
npx -y staff-device-client@latest --server 192.168.1.100 --name test-1

# 或者申请加入权限组（与上面的独立接入二选一）
npx -y staff-device-client@latest --server 192.168.1.100:9528 --group android-test
```

首次登录用 Server 运行账号读取 `~/.staff-device/admin-password.txt`，已设置密码的用户继续使用原密码。只分享 `Client:` 命令。客户端不会弹出确认框，仍需在管理页核对申请并批准，之后在测试环境使用 `adb devices` 查看设备。两端均支持 `--help` / `-h`、`--version` / `-v`。

### Docker 初始化脚本（共享模式）

Client 0.2.2 起，容器有其他主进程时可用 `-d`（`--daemon`）在后台启动一次，无需 `nohup` 或 `&`。`-y` 让 npx 无需安装确认。使用镜像内同一个运行账号，为每个执行环境单独挂载私有、可写的 `STAFF_DEVICE_HOME` 持久卷（默认 `~/.staff-device`）。**不要把身份文件打进镜像或让多个容器共用一个卷**，持有私钥就能以该客户端身份接入。只需独立授权时删掉示例中的 `--group android-test`。

```sh
npx -y staff-device-client@latest -d --server 192.168.1.100:9528 --group android-test
```

```sh
# 同一容器中查询或退出，不必传服务器地址
npx -y staff-device-client@latest status --json
npx -y staff-device-client@latest logs
npx -y staff-device-client@latest wait-ready --timeout 180
npx -y staff-device-client@latest stop
```

启动器在本地 ADB、单实例锁和停止通道就绪后返回，并显示客户端指纹及日志路径。后台运行不代表已经获批或手机已就绪；需要时用 `wait-ready` 等待。`logs` 查看最近 50 行后台日志，文件在 `STAFF_DEVICE_HOME/client/client-<ADB端口>.log`，达到约 1 MiB 后轮转并保留上一份。若指定了 `--adb-port`，查询、等待、日志和停止也要使用相同端口。`stop` 使用同一用户和 `STAFF_DEVICE_HOME` 下的本地停止凭据，不会终止整个 ADB Server。也可对实际 Client 进程发送 `SIGTERM` 或按 Ctrl+C；不要依赖 npx 包装进程的 PID。正常退出会清理本地登记、结束在线通道并通知已连接的服务端释放临时独占。**`stop` 不删除身份，不撤销持久授权。** 回收执行环境时，请在管理页明确撤权。若初始化器会回收所有子进程，请改由容器的进程管理器托管前台命令。

### 客户端身份与审批

Server 为每个连接生成随机挑战。Client 用原有的 Ed25519 私钥对挑战和接入请求一起签名。审批时核对的是客户端公钥指纹。

私钥保存在 `STAFF_DEVICE_HOME/client/*.key`，按服务端主机名或 IP 和端口、本地 ADB 端口、接入范围（USB 独占、独立共享或指定权限组）分别保存。相同组合保留原文件即可在重启后恢复已批准的权限；切换组合使用对应身份。只改 `--name` 不改变身份。新容器没有原文件会生成新身份，必须重新审批；密钥损坏或无法读写时不会退回临时身份。

## 序列号共享预览（Server 0.2.8 / Client 0.2.3）

手机仍由办公电脑原版 ADB 管理。使用本分支配套的本地包，按普通共享方式启动办公电脑 Server；不需 `--usbip`。容器内需 Node.js 24+、原版 adb、可用的私有回环端口和到 Server 的网络。无需在 Docker 宿主机安装接收器、加载模块、给容器挂设备目录或增加特权。重建后保留审批需复用本环境私有的 `STAFF_DEVICE_HOME`，可以用已有持久目录。

```sh
# 在独立容器中，先于 adb 或其他会启动 ADB 守护进程的工具运行
staff-device-client -d --adb-server --server 192.168.1.100

# 管理页核对指纹、批准后再执行
adb devices -l
adb -s SERIAL shell echo ok
staff-device-client status --json
staff-device-client wait-ready --device DEVICE_ID --timeout 180
```

- 可加 `--group NAME`；使用原共享身份、审批和权限组。移除一台只关闭该设备的通道。在线独立序列号客户端可以清空设备保留审批，撤权则删除身份。掉线时清空本地在线列表，重连后按最新分配恢复，不重放命令。
- Client 只在 `127.0.0.1` 提供本地 ADB 协议入口。端口（默认 5037）占用则拒绝启动，不会关闭已有服务。也可在启动前为 Client 和每个调用方设置同一 `ANDROID_ADB_SERVER_PORT`，或配合使用 `--adb-port PORT` 和 `adb -P PORT`。只在可信、独立的容器网络命名空间中使用，不要发布该端口。设备通信仍是未加密的 v2。
- `SERIAL` 是已核验的硬件序列号，`DEVICE_ID` 取自 `status` 的 `devices[].id`。`adb devices -l` 的 USB 信息来自办公电脑，`transport_id` 只标识当前容器内的一次连接，不是物理身份。`status` 和 `wait-ready` 会通过当前分配的设备通道执行只读的 `echo ok` 来确认连通性，不单凭本地列表判断。不会生成 USB 设备节点，仍用办公电脑的手机调试密钥。共享 Fastboot 仍使用下文 TCP 登记，不属于这个 ADB 入口。
- 此预览仅实现受限的 ADB 协议子集，支持设备跟踪、选择、Shell 和文件同步等设备服务，不透明转发办公电脑 5037。`adb forward`、`reverse`、`kill-server`、`connect`、`disconnect` 等管理请求不可用。依赖未支持命令的工具请先 `staff-device-client stop`，再以相同地址、端口及组启动不带 `--adb-server` 的原共享方式。降级旧 Server 前核对授权备份，旧版不识别清空后保留的独立共享审批。

## Linux USB 独占预览（Server 0.2.8 / Client 0.2.3）

**需要真实 USB 设备节点、独立调试身份或原生 Fastboot 时才选此模式。** 手机接在 Linux 办公电脑上，另一台 Linux 电脑接收 USB 接口并将它交给指定容器。普通共享仍用上面的快速开始，无需接收器。USB 独占只交接本机手机的标准 ADB 或 Fastboot 接口，不接管 MTP，不开启无线调试。

### 部署前检查

- **仅限互信的隔离网络**：接收器会将对端数据交给 Linux 内核，TCP v2、HTTP 和 WS 均不加密、不验证服务器身份。防火墙仅向接收机和受信客户端放行设备端口（默认 9528），向管理机放行管理端口（默认 9527）。不要对局域网开放 ADB 5037、裸 USB/IP 3240 或 Docker API。
- 三处均需 Node.js 24+；办公电脑和容器另需原版 Platform Tools。升级前在维护窗口停服，私密备份 Server 的设置目录，保留原安装包、启动参数和各环境的身份卷。不要把密钥放进镜像。
- **预览版不要用 `@latest`**。使用同一批本地包和从可信渠道取得的 `SHA256SUMS`（生成方式见下方「在测试环境运行 Client」）。先在有两个包的目录校验，失败就停止。下列安装命令按角色选择，使用独立安装前缀或专用镜像，避免覆盖已有服务。Server 首次安装须能解析运行依赖，Client 无运行时 npm 依赖。接收器的 Node 和 Client 必须由管理员安装在普通用户不可写的位置。

```sh
sha256sum -c SHA256SUMS

# 办公电脑
npm install -g ./staff-device-server-0.2.8.tgz
staff-device-server --version

# Docker 宿主机和容器镜像各装一次
npm install -g --offline ./staff-device-client-0.2.3.tgz
staff-device-client --version
```

### 一次性部署与日常接入

1. **办公电脑**：服务账号需有 USB 节点读写权限、Python 3.9+ 和支持单设备 `detach` / `attach` 的 ADB。先让手机授权本机，确认 `adb devices -l` 列出目标 USB 手机，`adb server-status` 显示 `usb_backend: LIBUSB`。`--usbip` 为新启动的 ADB 设置 `ADB_LIBUSB=1`，不会替换现有后端；若仍是 NATIVE，请在没有任务时由管理员切换。以下地址替换为办公电脑的内网 IPv4。

    ```sh
    staff-device-server --usbip --host 192.168.1.100
    ```

2. **Docker 宿主机**：安装匹配内核的 `vhci_hcd` 模块、`usbip` 和 `mknod`，不要运行会抢占虚拟手机的 ADB 服务。以 root 为每个工作环境运行一个接收器，固定上游地址、独立 slot 及对应的非 root UID。用系统服务管理器托管 Server 和接收器这两个前台进程；开机先加载模块，等接收器输出 `USB receiver ready` 再启动对应容器。

    ```sh
    sudo modprobe vhci_hcd
    sudo staff-device-client usb-receiver --server 192.168.1.100 --slot lab1 --uid 1000
    ```

3. **一次性容器模板**：接收器创建 `/dev/staff-device/lab1`，只将这个目录只读挂入容器。下列为 `docker run` 附加参数。示例用户 UID 1000，两个卷的根目录须预先设置为仅该用户可读写（目录权限 `0700`）。每个工作环境更换 slot 和两个卷名。不要挂整个宿主 USB 目录或 Docker socket，不给容器特权或创建设备节点的能力。未做此预配置的普通容器不能靠一条 npx 命令获得动态 USB 权限。

    ```sh
    --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
    --device-cgroup-rule='c 189:* rw' \
    --mount type=bind,src=/dev/staff-device/lab1,dst=/dev/bus/usb,readonly \
    -e HOME=/home/lab -e ADB_LIBUSB=0 -e STAFF_DEVICE_USBIP=1 \
    -v lab1-staff:/home/lab/.staff-device -v lab1-adb:/home/lab/.android
    ```

4. **容器内只启动一次**：使用独立、初始无设备的 ADB，`--server` 与接收器一致，不指定手机。未设置 `STAFF_DEVICE_USBIP=1` 时显式加 `--usbip`。不支持 `--group`。

    ```sh
    staff-device-client -d --server 192.168.1.100
    ```

5. **管理页分配**：在「客户端」核对指纹，选择手机并点击「允许 USB 独占」。首次连接还需在手机上核对并批准容器的独立 ADB 调试密钥。`.staff-device` 保存客户端审批身份（与共享模式分开），`.android` 保存 ADB 身份。重建容器复用该工作环境的两个卷、服务器地址和 ADB 端口，不复制宿主私钥。后台启动成功不等于获批或就绪。

之后在管理页直接增减手机，不用重建容器。**「清空设备」保留审批，「撤销身份」才删除授权。** 一台手机只能分给一个 USB 客户端；在线独占期间，同一硬件的普通共享、网页投屏、终端和控制不可用。卡片显示占用者、模式和容器上报的挂载、调试授权及就绪状态；「异常」可筛选未授权、容器 ADB 异常和归还告警。

**权限边界**：容器得到完整 ADB 接口，不过滤 `reverse`、切换引导模式等 ADB 请求。Fastboot 需单独勾选「另允许 Fastboot 查询和重启」，仅允许 `getvar`、`reboot` 和 `reboot-bootloader`，无厂商扩展、刷写或解锁。模式序列号不同时，先按下方「多模式身份」核验；不按型号、插口、IP 或 `transport_id` 推断身份。

### 验收与恢复

在容器内检查，`DEVICE_ID` 取自 `status` 的 `devices[].id`，`SERIAL` 为同一设备的真实 Android USB 序列号（挂载后对应 `adb` 字段）。**不要把两者互换**。多设备始终指定目标。

```sh
staff-device-client status --json
adb devices -l
staff-device-client wait-ready --device DEVICE_ID --timeout 180 --json
adb -s SERIAL shell getprop ro.serialno
adb -s SERIAL shell echo ok
adb -s SERIAL shell pm path android
```

- **Android**：应看到真实序列号、`device` 和 `usb:`，不是回环地址。确认 `ready: true`、序列号一致、Shell 返回 `ok`、包管理器返回 `package:` 路径。挂载不代表授权；`unauthorized` 要核对手机提示，`locked` 可能需要首次解锁。
- **动态增减**：让另一台手机保持同一个持续 Shell，移除目标，核对下方办公电脑归还结果后重新分配。目标应在原容器恢复，另一台的原会话应持续可用。清空最后一台后重新分配不应重新申请身份。
- **重启或断网**：只在允许中断目标任务时重启。先用 `staff-device-client status --device DEVICE_ID --json` 记录非空 `devices[0].bootId`，执行一次 `adb -s SERIAL reboot`，再执行 `staff-device-client wait-ready --device DEVICE_ID --after-boot OLD_BOOT_ID --timeout 180`。必须看到新的启动 ID，再复查 Shell 和包管理器。仅断网时恢复网络后使用普通 `wait-ready`，不要求启动 ID 改变。
- **Fastboot（可选）**：仅在已确认机型支持标准 Fastboot 且能安全退出时验证。用 `fastboot devices` 核对当前模式的 USB 序列号，执行 `fastboot -s BOOT_SERIAL getvar product`，不做 TCP 登记。`wait-ready` 判断的是 Android，不是 Fastboot。

恢复时按最新审批、原序列号和硬件档案核验，**不会重放中断的业务命令**。新保存的 USB 分配在 Server 重启后保留 `wait-ready` 所用的设备 ID。缺少可用 USB 接口、身份冲突或未授权时继续等待。

- **单台数据通道卡住**：容器从 Android 就绪变为 Shell 无响应，且该设备的 USB/IP 通道连续至少 15 秒没有收发，Server 只断开该设备的旧连接，等待重新挂载。正常空闲、仍有流量、等待首次授权或 Fastboot 不触发。
- **办公电脑 ADB 漏枚举**：仅对已分配、在线且未暂停的 USB 客户端，Server 可按 Linux 当前 USB 信息、原序列号及已登记别名接回唯一空闲的 ADB 接口，不抢占、不替手机确认授权。此路径只释放自己接管的接口，不能保证办公电脑 ADB 随即重新发现它。
- **后台进程退出**：仅 USB `-d` 有监护，输出的 PID 属于工作进程。成功启动后异常退出，等待 2 秒再启动，60 秒内最多重启 3 次。`stop`（包括等待重启期间）、主动退出、收到撤权、启动失败不会触发重启。监护进程、接收器或容器退出仍需外部启动。前台模式由进程管理器负责。

### 归还与回退

1. **先归还**。仅移除一台时在管理页取消该设备分配，不要停整个 Client。退出整个环境时先结束任务，在容器用原账号执行 `staff-device-client stop`，并停用对应的自动启动项。若需保留审批但避免下次自动接回，可先「清空设备」。不要删除两个身份卷。
2. **在办公电脑确认**。对返回 Android 的手机执行 `adb devices -l`、`adb -s SERIAL shell getprop ro.serialno` 和 `adb -s SERIAL shell echo ok`，核对原机、`device` 和 `ok`，且管理页无归还告警。`stop` 或 `attach` 返回成功本身不算归还完成。若仍在 Fastboot，先核对该模式的序列号，不能用 Android Shell 判断。
3. **停用对应接收器**。确认 `sudo find /dev/staff-device/lab1 -type c` 无遗留设备节点后，以正常停止信号结束该 slot 的接收器。不操作其他 slot、VHCI 端口或全局 ADB。接收器曾被强杀时，先停相关容器，重启相同 slot 的接收器清理旧节点，再检查。
4. **恢复共享**。可保留当前 Server 版本，其他设备继续共享；如需彻底关闭 USB 功能，等所有 USB 设备归还，安排维护窗口去掉 Server 的 `--usbip` 再重启。普通客户端不传 `--usbip`、不设 `STAFF_DEVICE_USBIP=1`，按原共享命令启动，复用原共享身份或单独审批。用 `adb devices` 核对回环入口和 Shell，USB 审批不会变成共享审批。
5. **如必须降版**，先停服、另存当前配置。用旧版匹配且经核验的备份在独立目录验证，复核授权、撤权及设备映射后再切换。不要让旧版直接改写包含 USB 授权的新配置，不要恢复过期的管理会话。

**归还异常**：导出器在释放 ADB 接口前取消旧请求，限时只读清理可能残留的回复；不向手机写命令，也不对 Fastboot 做此处理。对主动交出的 ADB 设备，释放接口并关闭句柄后，仅在原 USB 枚举和原 transport 仍匹配时尝试接回。约 6 秒内核对实际 Shell；仍为 `detached` 且接口空闲时最多额外重试一次。拔出或重新枚举则停止操作旧连接。

管理页显示「正在归还」时先等待。若提示接口已占用，不能推断占用者；若空闲仍为 `detached` 或未确认，检查目标手机的 USB 连接、权限和调试授权。不要强占接口、执行 `adb reconnect` 或重启全局 ADB：实验中单设备 `reconnect` 也曾导致宿主 ADB 退出并中断其他手机。

### 预览版验证范围

- **连续三机测试**：接收端为独立内核 KVM 中的非特权 Docker。一次连续运行 30 分 6.8 秒，三星 SM-N9860 经历单设备数据断流、6 轮动态归还与重新分配、一次普通重启，均恢复到原容器。容器内华为和办公电脑上另一台三星的长 Shell 分别完成 3163、5619 次收发检查，没有重开。停止 Client 后三机 Shell 均可用，宿主 ADB 进程未变，归还告警为零。
- **单项验证**：三星已验证复用身份卷重建容器、容器 ADB 退出和手机重启叠加断网及客户端工作进程退出后的恢复。华为 CAZ-AL10（Android 7.0）已验证 Android → Bootloader → 原版 Fastboot 查询及重启 → 核对新启动 ID 并恢复 Shell。故障注入已验证一次无效 `attach` 的定向重试，以及中途断流后清理残留 ADB 回复再归还。
- **共享模式**：隔离模拟 ADB 回归覆盖 v2 审批、重连、组授权恢复和撤权；在同版本 Server 启用、关闭 `--usbip` 时，离线 USB 授权和清空后的身份均保留，普通共享可独立接入。此项不代表旧版配置兼容性测试。

这些结果不能排除所有宿主 ADB 漏枚举、退出或 `detached` 情况。未验证真机 Fastbootd 或跨物理主机多日稳定性。

## 从源码运行

在接手机的电脑上，进入有 `package.json` 的项目根目录。已经装好依赖、构建完成的副本只需 `npm start`。全新源码使用 Node.js 24 和 npm，第一次先执行：

```sh
npm ci
npm run build
npm start
```

打开终端输出的 `Admin:` 地址，输入管理密码，等待 USB 设备出现。手机首次接入需要允许调试。点击设备上的「只读投屏」即可验证实时画面，不需要 Docker 或 Client。不要把管理密码发给别人。关闭浏览器不停止服务；回到终端按 Ctrl+C 才会停止。再次运行只需 `npm start`。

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
npx -y staff-device-server@latest --host 0.0.0.0
```

- 启动时分别查看 WSL 与 Windows 的 ADB 路径、版本和已有 ADB 服务的在线设备数。探测不会启动另一套 ADB。两边都有工具时，只有 Windows 有在线设备就选 Windows，否则优先 WSL；不会同时合并两个列表。若 Windows 的 ADB 服务尚未启动，可先用 Windows 的 `adb devices` 确认手机，或直接固定 Windows 来源。
- 「设置 → 工具设置」可重新检测、固定来源或恢复自动选择。切换系统后从 WSL 重启 **Staff Device Server** 生效，不必重启 ADB。也可临时指定 `--adb-path /mnt/c/platform-tools/adb.exe` 或 WSL 的 `adb` 绝对路径；命令行和环境变量优先，覆盖期间不能在页面修改。Fastboot 建议自动识别；手动路径需匹配运行系统。
- Windows 来源要求开启 WSL 互操作，WSL 能直接运行 Windows 的 `node.exe`（Node.js 24+），Windows 能访问 WSL 中的安装包及设置目录。由 Windows Node 运行同一份 Server，设备列表、Shell、投屏、桥接和网络监听都使用 Windows 侧，保留 WSL 下的 `~/.staff-device`（或 `--home`，须为私有目录，权限 `0700`）。不需要转发或开放 5037。
- 通过 `--list-interfaces` 检查所选系统的网卡地址，换系统时注意更新指定的 `--host`。Windows 模式使用 Windows 的内网地址和防火墙规则；`0.0.0.0` 不是客户端连接地址。仅共享给已核对指纹并批准的客户端。

### 接入远程测试环境（共享模式）

管理页跟随设备监听地址，没有独立开关。默认仅监听本机（`--host 127.0.0.1`）。远程 Docker 需要连接时，在「设置 → 网络与移动访问」选择办公电脑可达的**具体内网 IPv4** 和设备端口，保存并重启 Server。也可以修改 `settings.json` 的 `deviceHost`、`devicePort`。`--host 0.0.0.0` 可监听全部 IPv4 网卡，包括公网和虚拟网卡；它不是客户端连接地址。终端按网卡列出命令，选择容器可达的具体地址。防火墙仅向受信任测试机开放 `DEVICE_PORT`（默认 9528），向管理电脑开放 `WEB_PORT`（默认 9527）。不要开放 5037。

1. 打开控制台输出的 `Admin` 或 `Remote admin` 地址并登录。使用 `--web-port` 或 `WEB_PORT` 可修改管理端口。
2. 在「客户端 → 客户端接入信息」复制完整启动命令，默认使用 `@latest` 和后台模式，可切换前台或使用已验证的本地安装包。
3. 比对客户端日志与本机申请页面上的 SHA256 指纹，核对申请组与设备权限后批准。不要只凭名称、组名或来源 IP 审批。设备卡片中的短编号与客户端日志中的本地地址对应。
4. 远程 ADB 只登记明确授权、已完成调试配对、具有固定 IPv4:端口的端点。地址和首次核实的 `ro.serialno` 保存在本机 `remotes.json`。服务重启后按设置重连，只有核对原登记和硬件身份后才恢复转发。身份变化或不明时停止转发，若确实更换了手机，核实后先撤权、移除旧登记再重新添加。移除仅停止管理和自动重连，不会关闭共享主机的原版 ADB 连接。远端必须保持可达，手机重启后若不再监听，程序不能替它开启无线调试。

### 管理密码和远程登录

1. 管理页使用 HTTP 和 WebSocket（WS），默认端口 9527，不再提供 HTTPS 配置。本机访问 `http://127.0.0.1:9527`，远程访问例如 `http://192.168.1.100:9527`。**原远程 HTTPS 登录状态不会转到 HTTP，升级后需用原密码重新登录一次。**
2. 没有管理密码时首次启动会自动生成 8 位随机字母数字密码，日志只显示文件路径。Linux 上运行 `cat ~/.staff-device/admin-password.txt` 查看（自定义 `--home` 时使用对应目录）。仅在运行账号的私有目录中保存该文件，Windows 请限制目录访问权限。已有密码不会重置。可直接在本机或远程「设置 → 网络与移动访问」输入当前密码并修改为 8–128 个字符，保存后删除初始密码文件并撤销其他管理会话。编辑文本文件不能修改密码。
3. 普通登录限当前标签页，最长 8 小时。在个人电脑上勾选「记住登录」可保留 **90 天**，前台使用管理页时自动续期（每天最多更新一次），重启浏览器或 Server 不用重新登录。不同地址和端口分别登录。点击「退出登录」撤销当前会话。手机扫码配对仍为独立入口，不授予管理权限。

`admin.json` 保存加盐 scrypt 密码哈希和会话摘要，升级前请妥善备份设置目录。忘记密码时，主机管理员先停服，安全移走 `admin.json` 和可能存在的 `admin-password.txt`，再启动生成新密码。不要恢复旧会话文件。

### 权限组与共享访问

- **不传 `--group` 就是独立授权**。没有默认组，`--name` 只作显示（默认主机名）。同名不会自动入组。组名区分大小写，限 1–64 位 ASCII 字母、数字、点、下划线或短横线，首位须为字母或数字。组名不是凭据，每个新身份都要单独审批一次。
- 在「客户端」页，独立申请选好设备后点击「允许接入」。新组申请选好设备及可选的 USB Fastboot 权限后点击「批准并创建组」。已有组申请会列出成员及将继承的设备和 Fastboot 权限，核对后点击「批准并加入」，无需再次审批。每个组或独立客户端最多选 32 台手机，同一手机只选一个入口。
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
- **ADB 终端**：管理员在在线手机卡片测试 `getprop ro.product.model` 等命令，可带 `adb shell` 前缀。使用选定手机的 Android Shell v2，不运行宿主机 Shell。每次独立执行，输出上限 256 KiB、超时 30 秒，支持停止、复制、清空和最近 20 条内存历史。停止请求只关闭本次命令的通道，不能保证手机上的程序停止。
- **客户端**：复制接入命令、审批新身份，管理独立授权。组成员和设备权限在「权限组」页管理。在线客户端被撤权后需要重新启动 Client 才能再次申请。
- **常用命令**：在 Web 管理页复制 Docker 初始化、前台调试、查看状态与日志、等待就绪、停止、ADB 和 PM2 命令。只提供复制，不会自动执行。
- **活动记录**：仅保留本次进程内最近 100 条状态变化和控制事件，不记录投屏画面或输入内容。
- **设置**：查看工具路径和版本，重新检测已保存配置，选择自动识别、手动指定可信工具的绝对路径，或禁用 Fastboot / 投屏。点击「保存并应用」后生效，跨系统切换 ADB 需重启 Server。明确禁用 Fastboot 会清除包括组权限在内的 Fastboot 授权，启用后需重新批准。仅暂时找不到工具时停止提供 Fastboot，但不删除已保存的权限。工具路径指向运行服务端的电脑，启动参数或环境变量覆盖的字段不可在页面修改。新增 PATH 项仍需重启进程以继承环境。

### 手机和平板访问（可选）

1. 本机打开「设置 → 网络与移动访问」，选择本机内网 IPv4 和独立端口（默认 9529，使用 HTTP 和 WS）。`127.0.0.1` 仅用于本机验证。手动开启后仅在可信内网放行该端口；不要将管理端口开放给仅需投屏的设备。服务重启不会自动开启此入口。
2. 选择一台在线设备，默认只读，控制需另行勾选。二维码由本机生成，任何持码人均能领取该权限，勿转发。邀请两分钟有效，限用一次；重新生成会使上一张未领取的码失效。移动浏览器只可查看这台设备及使用已批准的投屏功能，不能管理客户端、工具、网络或其他手机。
3. 配对会话保存在浏览器当前标签页，最长 8 小时，可在本机逐一撤销或关闭入口全部撤销，已建立的投屏也会中断。移动控制和本机控制使用同一把控制锁。浏览器自检只检查 H.264 解码和画布可用性，不保证每款设备都能正常编码或允许输入注入。

## 在测试环境运行 Client

Client 没有运行时 npm 依赖。未发布时，在已执行 `npm ci` 的仓库根目录运行以下打包命令。保存本次构建的 `.tgz` 和校验清单，单独核对清单来源。以下启动示例为普通共享。

```sh
npm pack -w packages/server
npm pack -w packages/client
sha256sum staff-device-server-0.2.8.tgz staff-device-client-0.2.3.tgz > SHA256SUMS

# 办公电脑
npx -y --package ./staff-device-server-0.2.8.tgz staff-device-server

# 测试环境
npx --offline -y --package ./staff-device-client-0.2.3.tgz staff-device-client --server HOST:9528 --name test-1
```

也可在源码构建后直接运行 `node packages/client/dist/main.js` 并附上同样参数。Client 默认是前台常驻进程，按容器生命周期单独启动一次，不要放在每次执行的 Shell 初始化脚本里。客户端的 Linux 抽象套接字或 Windows 命名管道用于防止重复启动。

两端均支持 `ADB_PATH` 和 `ANDROID_ADB_SERVER_PORT`；Client 可用 `--adb-port` 覆盖。测试程序也必须用同一客户端 ADB Server（默认 5037）。使用独立、初始无设备的环境，不与办公电脑的 ADB Server 共用；启动发现既有设备时客户端会拒绝接入。默认共享模式审批后直接运行 `adb devices`、`adb shell`，多设备请使用 `adb -s 127.0.0.1:端口 …`。

- 本机管理员授权的是**整个执行环境**，包含有权访问其回环地址的 SSH 和 Shell 使用者。程序不隔离整个网络，不阻止执行环境另行连接其它地址。批准 ADB 代表允许广泛设备操作，包括 Shell、文件读写和重启，请用专用测试机。
- 共享模式只桥接指定 transport 的设备服务，不转发办公电脑整个 ADB Server。目标为日常 Shell、日志、同步文件、安装及常用设备端 socket；不支持任意 USB 透传。共享模式下 `adb reverse` 保持禁用：直接转发给办公电脑 ADB Server 不能保证端口回到原容器，也无法保证断线时只清理本会话的映射。不是所有原版命令和测试框架都已验证。
- 未审批申请约 5 分钟失效。掉线的连接租约保留约 2 分钟，租约到期不删除持久授权。恢复依赖稳定且唯一的设备序列号，不能防止伪造序列号。USB 重枚举时重建桥接，不自动重放中断的业务命令。`adb wait-for-device` 不保证系统就绪或已解锁。
- 投屏可选。本机优先使用 WebCodecs，远程浏览器没有 WebCodecs 时改用 H.264 Baseline 软件解码。在卡片按需启动，只读模式不会转发输入。投屏会向设备临时推送并运行 scrcpy-server；不要在禁止临时程序的设备上使用。手动暂停远程访问不能停止手机里已运行的测试。键盘仅支持基础功能键和可打印 ASCII。关闭页面不结束授权或解除手动暂停。

## 重启恢复和只读自检

- **ADB 在线不等于可以开始测试**。重新枚举后，服务端核对设备、重新选择 transport，共享模式在同一进程和分配下复用原 ADB 地址；USB 独占按已核验的身份重新挂载。Web 卡片和 Client 日志按设备短编号显示状态：`waiting` 等待 Shell、`booting` 等待 `sys.boot_completed=1`、`package` 等待包管理器、`locked` 等待当前用户首次解锁、`unconfirmed` 无法确认解锁状态、`ready` 基础就绪。就绪前仍可用已授权的 ADB 诊断。状态为周期采样，不代表屏幕未锁或目标应用已恢复。
- 本机「管理 → 只读自检」只检查当前模式。Android 检查上述四项，另查询 `/system/bin/sh` 文件属性和 `logcat -g` 缓冲区信息，不读取日志正文；Fastboot 查询 `product` 与 `is-userspace`。切换设备连接后清除旧结果。自检不切换模式、不代替刷机工具或应用测试。
- 手机仍须信任办公电脑的 ADB 密钥。普通重启后若手机保留授权，可自动重连；出现 `unauthorized` 需在手机上确认，首次解锁也可能需人工完成。设备离线时不会自行重启、解锁或重试中断的业务命令。

### 自动化查询和等待

在 Client 所在执行环境的另一个 Shell 中，使用相同的 `--adb-port`（默认 5037）。以下以已经安装的命令为例，也可以用上面的本地 `npx ... staff-device-client` 前缀。无需传服务器地址，不会启动第二个客户端。

```sh
staff-device-client status --json
staff-device-client wait-ready --device DEVICE_ID --timeout 180 --json
```

- `status` 成功查询不等于设备就绪。`wait-ready` 要求审批仍有效、Client 和桥接在线、本地 ADB 确认为 `device`、Android 报告 `ready`；超时、目标不唯一或参数错误返回非零。多设备用 `--device` 指定完整 ID、唯一短 ID（至少八位）或共享模式下的回环 ADB 地址。状态查询只读，本机同一执行环境中的其他用户也可能读到设备状态。
- **重启场景**：先用 `status --device DEVICE_ID --json` 记录非空的 `devices[0].bootId`，发出重启命令后执行 `staff-device-client wait-ready --device DEVICE_ID --after-boot OLD_BOOT_ID --timeout 180`。此时必须观测到不同的启动 ID；手机不提供时会超时。不加 `--after-boot` 只检查当前就绪，可能读到重启前的状态。完整字段见 [Client 文档](packages/client/README.md)。

## 可选：Fastboot 故障恢复

服务端找到 Fastboot 后自动枚举，但不会自动授权。共享模式需安装支持网络设备登记的 Platform Tools；Client 默认通过 PATH 查找 `fastboot`，也可以单独设置 `FASTBOOT_PATH`。

- 在本机管理页选中 USB 设备，另勾选「另允许 Fastboot 查询和重启」，再批准或更新分配。授权包含该设备返回 Android 后的 ADB 访问。远程 ADB 地址不提供 Fastboot。
- 默认按相同且唯一的 USB 序列号识别。不同序列号需事先在受控条件下核对，**不按插口、型号或 IP 猜测**。USB ADB 在线时，结束控制并撤销分配，在「管理 → 多模式身份」填入 Bootloader、Fastbootd 各自的序列号（空白沿用 Android 序列号），确认登记后再分配。已登记设备的稳定 ID、名称、备注和映射保留在 `profiles.json`，与客户端授权分别保存。解除关联后只保留名称和备注。
- 两个引导序列号不同的档案，还需 `getvar is-userspace` 返回匹配的 `no`（Bootloader）或 `yes`（Fastbootd）。无法确认时保持核验，不开放通道。两者相同时仅按登记的唯一引导序列号匹配。未登记的其他序列号不会继承分配；序列号重复、模式不符或同档案多个模式同时出现时停止转发。此机制不能识别伪造或填错的唯一序列号。
- **未确认机型支持标准 Fastboot 且可远程退出前，不要远程切入引导模式。** 厂商 Download Mode 等私有模式不在支持范围内。
- **仅共享模式**：设备进入该模式后，Client 用原版 `fastboot connect` 登记独立回环端口。通过 `fastboot devices` 查看目标，再用 `fastboot -s tcp:127.0.0.1:端口 getvar product` 查询。支持 `getvar`（含 `all`）、`reboot`、`reboot bootloader`，不开放下载、刷写、擦除或解锁，厂商诊断命令需额外审批。原版 ADB 的 `reboot bootloader` 和 `reboot fastboot` 服务也只对该授权开放；这不限制已授权 ADB Shell 本身能执行的操作。
- 测试脚本应检查 `FAILED` 和返回值，不应只看退出码，也不要自动重放重启。仅共享模式使用 TCP 登记，退出 Fastboot、暂停或撤权时客户端移除自己登记的地址；异常强制退出后若有遗留，核对后仅对那个地址执行 `fastboot disconnect tcp:127.0.0.1:端口`。Fastboot 登记跟随客户端用户目录，不随 ADB 端口隔离，务必使用独立执行环境。

## 可选：厂商协议扩展（仅共享模式）

在「管理 → 厂商扩展」为**当前在线客户端和指定设备**逐条登记完整协议请求。扩展权限仅限该客户端的当前连接租约，其他组员不继承，正常退出、租约到期或 Server 重启后需重新批准。每类最多 16 条，区分大小写，无通配符。只批准已向厂商确认用途的请求；名称过滤不能保证命令只读。授权 ADB 服务也允许在该服务连接中双向传输数据，不检查其私有负载。

- ADB：允许 `vendor`、`odm`、`oem` 命名空间的设备服务，例如 `vendor:status`，不开放 `host:`。普通 `adb shell` 中运行的厂商程序不属于此项；批准 ADB 本身已包含 Shell 操作权限。
- Fastboot：先批准基础 Fastboot 权限，再按需批准 `oem `、`odm:`、`vendor:` 开头的诊断请求，例如 `oem get-version`。仅这些扩展经服务端可选的 `usb` 模块访问标准 Fastboot bulk 接口，支持 `INFO`、`TEXT`、`OKAY`、`FAIL` 响应，不支持 `DATA` 阶段、私有 USB 协议或任意透传。基础查询、重启仍使用宿主机 Fastboot 工具，不依赖此模块。模块加载成功不代表系统驱动或 USB 权限允许访问。
- 修改或清除扩展会断开受影响的协议通道，包括其上的普通会话；基础权限仍在时可重连。撤销设备分配会清除对应扩展；撤销基础 Fastboot 权限或禁用工具也会清除 Fastboot 扩展，重新启用不会恢复。已发给设备的请求不能撤回。

共享模式验证范围：Android 真机验证过普通 ADB 重启恢复和 Android 只读自检。Bootloader/Fastbootd 往返及厂商请求使用原版工具和模拟设备验证，不能据此认定真实 USB 引导模式、Windows 驱动或某厂商定制版工具兼容。

## 开发和发布

根包私有。`server/` 和 `packages/client/src/` 为两个入口，`shared/` 由构建脚本分别打入两个包。`packages/server` 还包含 `web/` 的 Next.js 静态导出和 scrcpy-server。只构建单端可执行 `npm run build:server` 或 `npm run build:client`。Server 构建时优先使用仓库内 `tools/scrcpy-server-v3.3.3`，否则从官方 GitHub Release 获取，校验不符则构建失败。内网构建可事先准备该文件。构建产物、用户配置和私钥不提交。

两个包独立管理版本，不要求软件版本号一致。更改设备协议时需验证兼容性。

- 分支和 PR 在 Ubuntu、Windows 上检查类型、格式、实际 npm 包文件、仓库外的 npx 启动，并在隔离环境中用打包后的程序验证 Web、内置投屏文件、审批、断线重连、组授权恢复和撤权，不连接真机。普通提交不发布。
- 两个包在 npm 的 Trusted Publisher 中分别授权 `ChineseAStar/staff-device-bridge` 的 `publish-server.yml`（环境 `npm-server`）和 `publish-client.yml`（环境 `npm-client`）。两者都要允许 `npm publish`，仅允许暂存不足以直接发版。无需长期 npm Token 或单独的 `npm dist-tag` 权限。限制发布标签的创建权限，发布环境不设人工审批。
- 发布前同步目标工作区版本、锁文件和示例。只给 `codex-cloud` 已包含的提交打对应版本标签：`server-vX.Y.Z` 或 `client-vX.Y.Z` 走 `latest`，带 `-beta.N` 后缀走 `beta`。**推送标签即触发公开发布**：标签和双平台验证通过后，工作流通过 OIDC 直接发布已验证的 Ubuntu 安装包，并核对 npm 公开版本的完整性。无需再到 npm 点击审批。若发布后的核对失败，先检查公开版本，不要重复发布。

## 许可

本项目使用 Apache-2.0，见 [LICENSE](LICENSE)。内置的官方 scrcpy-server 未经修改，版权及许可见 [scrcpy-LICENSE.txt](packages/server/scrcpy-LICENSE.txt)。Web 所用第三方组件的许可随 Server 包分发。
