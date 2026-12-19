# Staff Device

将办公电脑上已授权的 Android 手机接入独立测试环境。不需要 Chat AI、Staff MCP、SSH 转发或 USB/IP。服务端运行本机管理页和独立 TLS 端口；一个 Client 进程只为批准的设备创建本地 ADB 入口。两端都使用原版 Platform Tools。

## 运行服务端

使用 Node.js 24、npm 和 `adb`。先在办公电脑确认 `adb devices -l` 可识别设备并在手机上完成调试授权。Windows 注意 USB 驱动，Linux 注意 USB 权限。不要用两套不同版本的 Platform Tools 反复接管同一个 ADB Server。

```sh
npm ci
npm run build
npm start
```

默认只在本机监听。需要供远端使用时，启动前将 `DEVICE_HOST` 设为办公电脑上 Docker 可以访问的**具体内网 IPv4**，例如 Linux 的 `export DEVICE_HOST=192.0.2.10` 或 PowerShell 的 `$env:DEVICE_HOST='192.0.2.10'`（示例地址请替换）。防火墙仅向受信任测试机开放 `DEVICE_PORT`（默认 9528）。不开放 5037 或管理页。

1. 在本机打开控制台输出的 `Admin` 链接。它含本次进程的管理密钥，禁止分享、转发或公开日志。浏览器将密钥保存在当前标签页中。管理服务仅监听 `127.0.0.1`，`WEB_PORT` 默认 9527。
2. 将 `Client` 行中的 `--server` 和 `--pin` 通过可信途径提供给目标测试环境；证书保存在 `STAFF_DEVICE_HOME`（默认个人目录下 `.staff-device`），私钥仅限服务用户可读。更换证书需要重新核对指纹。
3. 比对客户端在其终端显示的 SHA256 和本机页面上的申请，选择设备并批准。不要只凭名称或来源 IP 审批。设备卡片中的短编号与客户端日志中的本地地址对应。可修改分配或撤权。
4. 远程 ADB 只登记明确授权、已完成调试配对、具有固定 IPv4:端口的端点。连接时读取 `ro.serialno`，发生变化或身份不明则停止转发。移除仅停止管理和自动重连，不会关闭共享主机的原版 ADB 连接。远端必须保持可达，手机重启后若不再监听，程序不能替它开启无线调试。

## 在测试环境运行 Client

Client 的独立 npm 工作区是 `packages/client`，没有运行时 npm 依赖。未发布前在仓库根执行 `npm pack -w packages/client`，将生成的 `.tgz` 传给测试环境。**不要在未核对包名和发布者时从公共 npm 安装同名包。**

```sh
npx --offline -y --package ./staff-device-client-0.2.0.tgz staff-device-client --server HOST:9528 --pin HEX --name test-1
```

也可在源码构建后直接运行 `node packages/client/dist/main.js` 并附上同样参数。Client 是前台常驻进程，按容器生命周期单独启动一次，不要放在每次执行的 Shell 初始化脚本里。客户端身份只在内存，进程重建需重新审批。客户端的 Linux 抽象套接字或 Windows 命名管道用于防止重复启动。

两端均支持 `ADB_PATH` 和 `ANDROID_ADB_SERVER_PORT`；Client 可用 `--adb-port` 覆盖。测试程序也必须用同一客户端 ADB Server（默认 5037）。使用独立、初始无设备的环境，不与办公电脑的 ADB Server 共用；启动发现既有设备时客户端会拒绝接入。审批后直接运行 `adb devices`、`adb shell`，多设备请使用 `adb -s 127.0.0.1:端口 …`。

- 本机管理员授权的是**整个执行环境**，包含有权访问其回环地址的 SSH 和 Shell 使用者。程序不隔离整个网络，不阻止执行环境另行连接其它地址。批准 ADB 代表允许广泛设备操作，包括 Shell、文件读写和重启，请用专用测试机。
- 只桥接指定 transport 的设备服务，不转发办公电脑整个 ADB Server。目标为日常 Shell、日志、同步文件、安装及常用设备端 socket；不支持 `adb reverse`、任意 USB 透传。不是所有原版命令和测试框架都已验证。
- 分配和远程地址只保留在本次服务进程内。未审批申请约 5 分钟失效，客户端掉线保留授权约 2 分钟；手机掉线而 Client 仍在线时不释放分配。恢复依赖稳定且唯一的设备序列号，不能防止伪造序列号。USB 重枚举时重建桥接，不自动重放中断的业务命令。`adb wait-for-device` 不保证系统就绪或已解锁。
- 投屏可选。将 `SCRCPY_SERVER_PATH` 指向自行校验的官方 `scrcpy-server-v3.3.3` 文件，重启服务，使用支持 WebCodecs H.264 的浏览器。在卡片按需启动，只读模式不会转发输入。投屏会向设备临时推送并运行 scrcpy-server；不要在禁止临时程序的设备上使用。人工接管会暂停远程通道，但不能停止手机里已运行的测试。键盘仅支持基础功能键和可打印 ASCII。关闭页面不结束授权或解除手动暂停。

## 可选：Fastboot 故障恢复

在连接手机的电脑上设置 `FASTBOOT_PATH` 为可信的原版 `fastboot` 可执行文件路径后启动服务。不设置时不枚举 Fastboot，也不会开放相应权限。两端需安装支持网络设备登记的 Platform Tools；Client 默认通过 PATH 查找 `fastboot`，也可以单独设置 `FASTBOOT_PATH`。

- 在本机管理页选中 USB 设备，另勾选「另允许 Fastboot 查询和重启」，再批准或更新分配。授权包含该设备返回 Android 后的 ADB 访问。远程 ADB 地址不提供 Fastboot。
- 仅在 USB 序列号相同且唯一时延续分配，不按 USB 插口或设备型号推测身份。换序列号会出现新设备，需要人工核对和重新分配。相同序列号同时出现在两种模式或多台手机上时暂停通道。未确认机型支持标准 Fastboot 和可远程退出前，不要远程切入引导模式。
- 设备进入该模式后，Client 用原版 `fastboot connect` 登记独立回环端口。通过 `fastboot devices` 查看目标，再用 `fastboot -s tcp:127.0.0.1:端口 getvar product` 查询。支持 `getvar`（含 `all`）、`reboot`、`reboot bootloader`，不透传下载、刷写、擦除、解锁或厂商命令。原版 ADB 的 `reboot bootloader` 和 `reboot fastboot` 服务也只对该授权开放；这不限制已授权 ADB Shell 本身能执行的操作。
- 测试脚本应检查 `FAILED` 和返回值，不应只看退出码，也不要自动重放重启。退出 Fastboot、暂停或撤权时客户端移除自己登记的地址；异常强制退出后若有遗留，核对后仅对那个地址执行 `fastboot disconnect tcp:127.0.0.1:端口`。Fastboot 登记跟随客户端用户目录，不随 ADB 端口隔离，务必使用独立执行环境。

## 开发和发布

`server` 是 Node 服务，`web` 是 Next.js App Router 静态导出，`shared` 是管理类型、ADB 调用和通信协议。`npm run typecheck`、`npm run format:check`、`npm run build` 在根目录执行。构建产物不提交。修改 Web 后重新构建；生产不需要额外 Next.js 进程。

根包为私有。只有 `packages/client` 预留公开发布，`prepack` 将共享代码打进一个带 shebang 的 JS。发布前确认 npm 包名归属、首次发布权限、GitHub 环境 `npm-client` 的审批与 tag 保护，以及 npm Trusted Publisher 的仓库和工作流 `publish-client.yml`。不要提交 npm Token。若尚未建立 npm 包或信任关系，需由所有者先完成首次开通。

仅在明确授权发布后更新客户端版本和根锁文件、同步示例，提交至 `codex-cloud`。推送 `client-vX.Y.Z` 标签会触发 `.github/workflows/publish-client.yml`：检查提交归属及版本、打包、核对文件清单、离线 npx 冒烟，再经独立 OIDC job 发布同一 tarball。普通分支提交、服务端构建不会发布。成功后按客户端 README 固定版本使用。
