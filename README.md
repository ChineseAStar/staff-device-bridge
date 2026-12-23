# Staff Device Bridge

将办公电脑上已授权的 Android 设备接入远程 Docker、开发或自动化测试环境。使用原版 ADB 和 Fastboot，默认共享模式不需要将 USB 或整台电脑的 ADB Server 暴露给客户端。服务端提供 Web 控制台、独立投屏、设备分配和重启就绪检测。一个客户端进程只为批准的设备创建本地入口。

## 快速开始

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

### Docker 初始化脚本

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

私钥保存在 `STAFF_DEVICE_HOME/client/*.key`，按服务端主机名或 IP 和端口、本地 ADB 端口、组名（或不分组）分别保存。相同组合保留原文件即可在重启后恢复已批准的权限；切换组合使用对应身份。只改 `--name` 不改变身份。新容器没有原文件会生成新身份，必须重新审批；密钥损坏或无法读写时不会退回临时身份。

## Linux USB 独占预览（Server 0.2.8 / Client 0.2.3）

需要真实 USB 序列号、`adb -d` 或原生 Fastboot 时使用。默认仍为原来的共享模式。**预览版先使用核验过的本地包**（打包命令见下文），以下假设已安装相应版本。只用于专用、相互信任的隔离环境：接收机会把对端数据交给 Linux USB 内核驱动，协议不验证服务器身份。不要向局域网开放裸 USB/IP、5037 或 Docker API。

1. **接手机的 Linux 电脑**：需要 Python 3.9+、可读写对应 USB 节点、支持单设备 detach/attach 的 Platform Tools。`adb server-status` 应显示 `usb_backend: LIBUSB`。`--usbip` 为新启动的 ADB 设置 `ADB_LIBUSB=1`，不会替换已有后端；若仍为 NATIVE，请在无任务时由管理员切换。先让手机授权这台电脑。

    ```sh
    staff-device-server --usbip --host 192.168.1.100
    ```

2. **另一台 Linux Docker 宿主机**：安装发行版的 `usbip`、`mknod` 和匹配内核模块，用可信的本地 Client 安装运行下列前台服务，每个工作环境独立一个 slot。宿主机重启后先启动接收器，再启动容器。接收机不要运行会主动抢占虚拟手机的 ADB 服务。

    ```sh
    sudo modprobe vhci_hcd
    sudo staff-device-client usb-receiver --server 192.168.1.100 --slot lab1 --uid 1000
    ```

3. **一次性容器模板**：接收器创建 root 管理的 `/dev/staff-device/lab1`，只将这个目录只读挂入容器。以下为 `docker run` 的附加参数，假设镜像内用户 UID 1000、HOME 为 `/home/lab`，两个挂载点预先建好并仅该用户可写。每个工作环境更换 slot 和两个卷名。不要挂整个宿主机 USB 目录、Docker socket，或给容器特权、创建设备节点的能力。

    ```sh
    --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
    --device-cgroup-rule='c 189:* rw' \
    --mount type=bind,src=/dev/staff-device/lab1,dst=/dev/bus/usb,readonly \
    -e HOME=/home/lab -e ADB_LIBUSB=0 -e STAFF_DEVICE_USBIP=1 \
    -v lab1-staff:/home/lab/.staff-device -v lab1-adb:/home/lab/.android
    ```

4. **容器内**：使用与接收器一致的 `--server`，启动一次。未设置 `STAFF_DEVICE_USBIP=1` 时显式加 `--usbip`。不支持 `--group`。不要把宿主机私钥复制到容器中。

    ```sh
    staff-device-client -d --server 192.168.1.100
    ```

在「客户端」核对指纹和 **USB 独占** 提示，选择手机后批准。首次连接还要在手机上确认容器的独立调试密钥。`.staff-device` 保留审批身份（与共享模式分开），`.android` 保留 ADB 身份。容器重建后复用原来的两个卷、地址和 ADB 端口。用 `adb devices -l`、`adb -s SERIAL shell`、`fastboot devices` 检查，客户端 `status` 中的 `adb` 为 Android USB 序列号。USB 已挂载不代表手机已授权或 Android 已就绪。

- 不在启动时指定手机。审批后可在线增减设备，清空最后一台仍保留身份，「撤销身份」才删除审批。容器模板已经预留设备目录和规则后，增减设备不用重建；普通未配置容器不能只靠 npx 获得 USB 权限。
- 只交接本机手机的标准 ADB 或 Fastboot 接口，不接管 MTP。在线独占时同一硬件的共享通道、网页投屏、终端和控制不可用；页面保留设备、占用者及交接模式。暂停或断线会回收通道，重连按最新授权恢复，不重放业务命令。异常强杀接收器时先停止相关容器，重启接收器清理残留节点后再用。
- **ADB 是完整 USB 接口**，不再过滤 ADB 服务、`reverse` 或切换引导模式的请求。Fastboot 另行勾选，只开放 `getvar`、`reboot` 和 `reboot-bootloader`，不提供厂商扩展。模式序列号不同请先按下方「多模式身份」核验；不按插口推断。Android 重启后等待本机 ADB 核实启动进度再交接，防止误挂启动过程中的临时配置。若归还后仍显示 `detached`，先核实唯一设备并仅针对该设备检查 `adb -s SERIAL attach`，不要自动重启整套 ADB。

**验证边界**：已在 KVM 独立内核和非特权 Docker 上验证真机 USB 识别、动态分配、网络中断恢复及两个身份卷复用。华为真机在容器内完成了 Fastboot 查询和重启，但返回 Android 时有过宿主 ADB 漏枚举、归还后仍为 `detached` 的情况；此时不会猜测身份或重启全局 ADB，请在现场核实并重新连接该手机。尚未完整验证手机确认容器密钥后的跨重建 Shell、真机 Fastbootd 或跨物理主机长稳运行。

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

### 接入远程测试环境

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

Client 没有运行时 npm 依赖。未发布时，在已执行 `npm ci` 的仓库根目录运行以下打包命令。将对应 `.tgz` 交给各自的运行环境。

```sh
npm pack -w packages/server
npm pack -w packages/client

# 办公电脑
npx -y --package ./staff-device-server-0.2.8.tgz staff-device-server

# 测试环境
npx --offline -y --package ./staff-device-client-0.2.3.tgz staff-device-client --server HOST:9528 --name test-1
```

也可在源码构建后直接运行 `node packages/client/dist/main.js` 并附上同样参数。Client 默认是前台常驻进程，按容器生命周期单独启动一次，不要放在每次执行的 Shell 初始化脚本里。客户端的 Linux 抽象套接字或 Windows 命名管道用于防止重复启动。

两端均支持 `ADB_PATH` 和 `ANDROID_ADB_SERVER_PORT`；Client 可用 `--adb-port` 覆盖。测试程序也必须用同一客户端 ADB Server（默认 5037）。使用独立、初始无设备的环境，不与办公电脑的 ADB Server 共用；启动发现既有设备时客户端会拒绝接入。审批后直接运行 `adb devices`、`adb shell`，多设备请使用 `adb -s 127.0.0.1:端口 …`。

- 本机管理员授权的是**整个执行环境**，包含有权访问其回环地址的 SSH 和 Shell 使用者。程序不隔离整个网络，不阻止执行环境另行连接其它地址。批准 ADB 代表允许广泛设备操作，包括 Shell、文件读写和重启，请用专用测试机。
- 只桥接指定 transport 的设备服务，不转发办公电脑整个 ADB Server。目标为日常 Shell、日志、同步文件、安装及常用设备端 socket；不支持任意 USB 透传。共享模式下 `adb reverse` 保持禁用：直接转发给办公电脑 ADB Server 不能保证端口回到原容器，也无法保证断线时只清理本会话的映射。不是所有原版命令和测试框架都已验证。
- 未审批申请约 5 分钟失效。掉线的连接租约保留约 2 分钟，租约到期不删除持久授权。恢复依赖稳定且唯一的设备序列号，不能防止伪造序列号。USB 重枚举时重建桥接，不自动重放中断的业务命令。`adb wait-for-device` 不保证系统就绪或已解锁。
- 投屏可选。本机优先使用 WebCodecs，远程浏览器没有 WebCodecs 时改用 H.264 Baseline 软件解码。在卡片按需启动，只读模式不会转发输入。投屏会向设备临时推送并运行 scrcpy-server；不要在禁止临时程序的设备上使用。手动暂停远程访问不能停止手机里已运行的测试。键盘仅支持基础功能键和可打印 ASCII。关闭页面不结束授权或解除手动暂停。

## 重启恢复和只读自检

- **ADB 在线不等于可以开始测试**。重新枚举后，服务端核对设备、重新选择 transport，Client 在同一进程和分配下复用原 ADB 地址。Web 卡片和 Client 日志按设备短编号显示状态：`waiting` 等待 Shell、`booting` 等待 `sys.boot_completed=1`、`package` 等待包管理器、`locked` 等待当前用户首次解锁、`unconfirmed` 无法确认解锁状态、`ready` 基础就绪。就绪前仍可用已授权的 ADB 诊断。状态为周期采样，不代表屏幕未锁或目标应用已恢复。
- 本机「管理 → 只读自检」只检查当前模式。Android 检查上述四项，另查询 `/system/bin/sh` 文件属性和 `logcat -g` 缓冲区信息，不读取日志正文；Fastboot 查询 `product` 与 `is-userspace`。切换设备连接后清除旧结果。自检不切换模式、不代替刷机工具或应用测试。
- 手机仍须信任办公电脑的 ADB 密钥。普通重启后若手机保留授权，可自动重连；出现 `unauthorized` 需在手机上确认，首次解锁也可能需人工完成。设备离线时不会自行重启、解锁或重试中断的业务命令。

### 自动化查询和等待

在 Client 所在执行环境的另一个 Shell 中，使用相同的 `--adb-port`（默认 5037）。以下以已经安装的命令为例，也可以用上面的本地 `npx ... staff-device-client` 前缀。无需传服务器地址，不会启动第二个客户端。

```sh
staff-device-client status --json
staff-device-client wait-ready --device DEVICE_ID --timeout 180 --json
```

- `status` 成功查询不等于设备就绪。`wait-ready` 要求审批仍有效、Client 和桥接在线、本地 ADB 确认为 `device`、Android 报告 `ready`；超时、目标不唯一或参数错误返回非零。多设备用 `--device` 指定完整 ID、唯一短 ID（至少八位）或回环 ADB 地址。状态查询只读，本机同一执行环境中的其他用户也可能读到设备状态。
- **重启场景**：先用 `status --device DEVICE_ID --json` 记录非空的 `devices[0].bootId`，发出重启命令后执行 `staff-device-client wait-ready --device DEVICE_ID --after-boot OLD_BOOT_ID --timeout 180`。此时必须观测到不同的启动 ID；手机不提供时会超时。不加 `--after-boot` 只检查当前就绪，可能读到重启前的状态。完整字段见 [Client 文档](packages/client/README.md)。

## 可选：Fastboot 故障恢复

服务端找到 Fastboot 后自动枚举，但不会自动授权。两端需安装支持网络设备登记的 Platform Tools；Client 默认通过 PATH 查找 `fastboot`，也可以单独设置 `FASTBOOT_PATH`。

- 在本机管理页选中 USB 设备，另勾选「另允许 Fastboot 查询和重启」，再批准或更新分配。授权包含该设备返回 Android 后的 ADB 访问。远程 ADB 地址不提供 Fastboot。
- 默认按相同且唯一的 USB 序列号识别。不同序列号需事先在受控条件下核对，**不按插口、型号或 IP 猜测**。USB ADB 在线时，结束控制并撤销分配，在「管理 → 多模式身份」填入 Bootloader、Fastbootd 各自的序列号（空白沿用 Android 序列号），确认登记后再分配。已登记设备的稳定 ID、名称、备注和映射保留在 `profiles.json`，与客户端授权分别保存。解除关联后只保留名称和备注。
- 两个引导序列号不同的档案，还需 `getvar is-userspace` 返回匹配的 `no`（Bootloader）或 `yes`（Fastbootd）。无法确认时保持核验，不开放通道。两者相同时仅按登记的唯一引导序列号匹配。未登记的其他序列号不会继承分配；序列号重复、模式不符或同档案多个模式同时出现时停止转发。此机制不能识别伪造或填错的唯一序列号。
- **未确认机型支持标准 Fastboot 且可远程退出前，不要远程切入引导模式。** 厂商 Download Mode 等私有模式不在支持范围内。
- 设备进入该模式后，Client 用原版 `fastboot connect` 登记独立回环端口。通过 `fastboot devices` 查看目标，再用 `fastboot -s tcp:127.0.0.1:端口 getvar product` 查询。支持 `getvar`（含 `all`）、`reboot`、`reboot bootloader`，不开放下载、刷写、擦除或解锁，厂商诊断命令需额外审批。原版 ADB 的 `reboot bootloader` 和 `reboot fastboot` 服务也只对该授权开放；这不限制已授权 ADB Shell 本身能执行的操作。
- 测试脚本应检查 `FAILED` 和返回值，不应只看退出码，也不要自动重放重启。退出 Fastboot、暂停或撤权时客户端移除自己登记的地址；异常强制退出后若有遗留，核对后仅对那个地址执行 `fastboot disconnect tcp:127.0.0.1:端口`。Fastboot 登记跟随客户端用户目录，不随 ADB 端口隔离，务必使用独立执行环境。

## 可选：厂商协议扩展

在「管理 → 厂商扩展」为**当前在线客户端和指定设备**逐条登记完整协议请求。扩展权限仅限该客户端的当前连接租约，其他组员不继承，正常退出、租约到期或 Server 重启后需重新批准。每类最多 16 条，区分大小写，无通配符。只批准已向厂商确认用途的请求；名称过滤不能保证命令只读。授权 ADB 服务也允许在该服务连接中双向传输数据，不检查其私有负载。

- ADB：允许 `vendor`、`odm`、`oem` 命名空间的设备服务，例如 `vendor:status`，不开放 `host:`。普通 `adb shell` 中运行的厂商程序不属于此项；批准 ADB 本身已包含 Shell 操作权限。
- Fastboot：先批准基础 Fastboot 权限，再按需批准 `oem `、`odm:`、`vendor:` 开头的诊断请求，例如 `oem get-version`。仅这些扩展经服务端可选的 `usb` 模块访问标准 Fastboot bulk 接口，支持 `INFO`、`TEXT`、`OKAY`、`FAIL` 响应，不支持 `DATA` 阶段、私有 USB 协议或任意透传。基础查询、重启仍使用宿主机 Fastboot 工具，不依赖此模块。模块加载成功不代表系统驱动或 USB 权限允许访问。
- 修改或清除扩展会断开受影响的协议通道，包括其上的普通会话；基础权限仍在时可重连。撤销设备分配会清除对应扩展；撤销基础 Fastboot 权限或禁用工具也会清除 Fastboot 扩展，重新启用不会恢复。已发给设备的请求不能撤回。

验证范围：Android 真机验证过普通 ADB 重启恢复和 Android 只读自检。Bootloader/Fastbootd 往返及厂商请求使用原版工具和模拟设备验证，不能据此认定真实 USB 引导模式、Windows 驱动或某厂商定制版工具兼容。

## 开发和发布

根包私有。`server/` 和 `packages/client/src/` 为两个入口，`shared/` 由构建脚本分别打入两个包。`packages/server` 还包含 `web/` 的 Next.js 静态导出和 scrcpy-server。只构建单端可执行 `npm run build:server` 或 `npm run build:client`。Server 构建时优先使用仓库内 `tools/scrcpy-server-v3.3.3`，否则从官方 GitHub Release 获取，校验不符则构建失败。内网构建可事先准备该文件。构建产物、用户配置和私钥不提交。

两个包独立管理版本，不要求软件版本号一致。更改设备协议时需验证兼容性。

- 分支和 PR 在 Ubuntu、Windows 上检查类型、格式、实际 npm 包文件、仓库外的 npx 启动，并在隔离环境中用打包后的程序验证 Web、内置投屏文件、审批、断线重连、组授权恢复和撤权，不连接真机。普通提交不发布。
- 两个包在 npm 的 Trusted Publisher 中分别授权 `ChineseAStar/staff-device-bridge` 的 `publish-server.yml`（环境 `npm-server`）和 `publish-client.yml`（环境 `npm-client`）。两者都要允许 `npm publish`，仅允许暂存不足以直接发版。无需长期 npm Token 或单独的 `npm dist-tag` 权限。限制发布标签的创建权限，发布环境不设人工审批。
- 发布前同步目标工作区版本、锁文件和示例。只给 `codex-cloud` 已包含的提交打对应版本标签：`server-vX.Y.Z` 或 `client-vX.Y.Z` 走 `latest`，带 `-beta.N` 后缀走 `beta`。**推送标签即触发公开发布**：标签和双平台验证通过后，工作流通过 OIDC 直接发布已验证的 Ubuntu 安装包，并核对 npm 公开版本的完整性。无需再到 npm 点击审批。若发布后的核对失败，先检查公开版本，不要重复发布。

## 许可

本项目使用 Apache-2.0，见 [LICENSE](LICENSE)。内置的官方 scrcpy-server 未经修改，版权及许可见 [scrcpy-LICENSE.txt](packages/server/scrcpy-LICENSE.txt)。Web 所用第三方组件的许可随 Server 包分发。
