#!/bin/bash
# 只管理本机的一个系统服务。交付目录和安装路径都必须由管理员独占维护。
set -euo pipefail
export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077

name=staff-device-usb
unit=$name.service
system=/etc/systemd/system
fragment=$system/$unit
wants=$system/multi-user.target.wants
link=$wants/$unit
lib=/usr/local/lib/$name
binary=$lib/$name
receipt=$lib/SHA256SUMS
config=/etc/$name.conf
runtime=/run/$name
inventory=$runtime/inventory

usage() {
    cat <<'EOF'
在已独立核验的交付目录，以本机 root 执行：
  ./install.sh install --server HOST:PORT --trust-isolated-network
  ./install.sh start       启用开机启动，启动服务后执行只读 check
  ./install.sh status      查看 systemd 状态、FD 计数及 inventory 状态
  ./install.sh stop        正常排空；确认清理完毕才撤销开机启动
  ./install.sh upgrade     已停妥时从新包升级，不改配置、不启动
  ./install.sh uninstall   已停妥时移除已核验的安装文件及配置
仅限互信隔离网络。启动前按 README 核对宿主和容器版本、权限。
EOF
}

die() { printf '错误：%s\n' "$*" >&2; exit 1; }
absent() { [[ ! -e $1 && ! -L $1 ]]; }

validate_server() {
    local host port part parts
    [[ $1 =~ ^([a-z0-9.-]{1,253}):([1-9][0-9]{0,4})$ ]] || die '需要小写 DNS 名或 IPv4，且必须带端口'
    host=${BASH_REMATCH[1]} port=${BASH_REMATCH[2]}
    [[ $host != 0.0.0.0 && $host != *. && $port -le 65535 ]] || die '无效的地址或端口'
    IFS=. read -r -a parts <<< "$host"
    if [[ $host =~ ^[.0-9]+$ ]]; then
        [[ ${#parts[@]} == 4 ]] || die '无效的 IPv4 地址'
        for part in "${parts[@]}"; do
            [[ $part =~ ^(0|[1-9][0-9]{0,2})$ && $part -le 255 ]] || die '无效的 IPv4 地址'
        done
    else
        for part in "${parts[@]}"; do
            [[ $part =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || die '无效的 DNS 名'
        done
    fi
}

# 不接受符号链接、多重硬链接、非 root 所有的文件或可改写的父目录。
owned_file() {
    [[ -f $1 && ! -L $1 && $(stat -c '%u:%g:%a:%h' -- "$1") == "0:0:$2:1" ]]
}

trusted_dir() {
    local mode
    [[ -d $1 && ! -L $1 && $(stat -c %u -- "$1") == 0 ]] || die "不可信目录：$1"
    mode=$(stat -c %a -- "$1")
    (( (8#$mode & 022) == 0 )) || die "目录允许非 root 写入：$1"
}

verify_package() {
    local f mode
    cd -P -- "$(dirname -- "$0")"
    trusted_dir .
    for f in "$name" "$unit" install.sh README.md LICENSE THIRD_PARTY_NOTICES.txt SHA256SUMS; do
        [[ -f $f && ! -L $f && $(stat -c '%u:%h' -- "$f") == 0:1 ]] || die "交付文件缺失、非 root 所有或为链接：$f"
        mode=$(stat -c %a -- "$f")
        (( (8#$mode & 022) == 0 )) || die "交付文件允许非 root 写入：$f"
    done
    # 固定重算文件集合，不按清单提供的任意路径读取文件。
    sha256sum "$name" "$unit" install.sh README.md LICENSE THIRD_PARTY_NOTICES.txt | cmp -s - SHA256SUMS || die '交付包校验失败'
}

installed_sums() { sha256sum "$binary" "$fragment" "$config"; }

verify_install() {
    trusted_dir "$lib"
    owned_file "$binary" 755 && owned_file "$fragment" 644 && owned_file "$config" 600 && owned_file "$receipt" 600 || die '安装文件类型、属主或权限异常'
    installed_sums | cmp -s - "$receipt" || die '安装文件或配置已变动，拒绝接管'
    IFS= read -r line < "$config"
    server=${line#STAFF_DEVICE_SERVER=}
    validate_server "$server"
    printf 'STAFF_DEVICE_SERVER=%s\n' "$server" | cmp -s - "$config" || die '配置只能包含一行 STAFF_DEVICE_SERVER'
}

# 绝不执行配置内容，也不继承远端总线地址或用户级 manager 设置。
ctl() { env -i PATH="$PATH" LC_ALL=C systemctl --system --no-pager --no-ask-password "$@"; }

check_platform() {
    local version
    version=$(ctl show -p Version --value)
    [[ $(uname -sm) == 'Linux x86_64' && $version =~ ^255([.-]|$) && -f /sys/fs/cgroup/cgroup.controllers ]] &&
        grep -Eq '^ID="?ubuntu"?$' /etc/os-release && grep -Eq '^VERSION_ID="?24\.04"?$' /etc/os-release ||
        die '仅支持 Linux x86-64、Ubuntu 24.04、systemd 255、cgroup v2'
}

snapshot() {
    local rc=0
    state=$(ctl show --all -p Id,LoadState,FragmentPath,DropInPaths,NeedDaemonReload,UnitFileState,ActiveState,SubState,Job,MainPID,Result,StatusText,NRestarts,NFileDescriptorStore,FileDescriptorStoreMax "$unit") || rc=$?
    if (( rc != 0 )); then
        [[ $rc == 4 ]] && has LoadState=not-found || die '无法查询本机 systemd 状态'
    fi
}

has() { [[ $'\n'$state$'\n' == *$'\n'"$1"$'\n'* ]]; }

inventory_state() {
    if absent "$runtime"; then
        echo absent
    elif [[ -L $runtime || ! -d $runtime || $(stat -c '%u:%g:%a' -- "$runtime") != 0:0:700 ]]; then
        echo invalid
    elif absent "$inventory"; then
        echo absent
    elif ! owned_file "$inventory" 600; then
        echo invalid
    elif printf '{}' | cmp -s - "$inventory"; then
        echo empty
    else
        echo pending
    fi
}

no_job() {
    has "Id=$unit" && has DropInPaths= && { has Job= || has Job=0; } || die '同名 unit、覆盖配置或排队任务无法排除'
}

managed_unit() {
    snapshot
    no_job
    has LoadState=loaded && has "FragmentPath=$fragment" && has NeedDaemonReload=no && has FileDescriptorStoreMax=128 || die '不是已加载的原 unit，拒绝操作'
    if absent "$link"; then
        has UnitFileState=disabled || die '存在未知启用方式'
    else
        [[ -L $link && $(readlink -- "$link") == "$fragment" ]] && has UnitFileState=enabled || die '未知的开机链接'
    fi
}

clean() {
    has ActiveState=inactive && has SubState=dead && has MainPID=0 && has Result=success && has NFileDescriptorStore=0 || die '未干净停止或 FD 状态不明；请保留原 unit 和记录，查看 status'
    case $(inventory_state) in
        absent|empty) ;;
        *) die 'inventory 非空或不可信；请保留原 unit 和记录' ;;
    esac
}

stopped() {
    managed_unit
    clean
    has UnitFileState=disabled || die '请先显式执行 stop'
}

# 单文件同目录发布。新装绝不覆盖；升级只替换已按收据核验的固定文件。
publish() {
    local target=$1 mode=$2
    tmp=$(mktemp -- "$target.XXXXXXXX")
    if [[ $target == "$receipt" ]]; then
        installed_sums > "$tmp"
    else
        install -m "$mode" -- "${target##*/}" "$tmp"
    fi
    if [[ $action == install ]]; then
        mv -nT -- "$tmp" "$target"
        absent "$tmp" || die "拒绝覆盖：$target"
    else
        mv -T -- "$tmp" "$target"
    fi
    tmp=
}

install_files() {
    verify_package
    if [[ $action == install ]]; then
        for f in "$lib" "$fragment" "$fragment.d" "$config" "$link"; do
            absent "$f" || die "路径已占用：$f"
        done
        snapshot
        no_job
        has LoadState=not-found && has FragmentPath= || die '已有同名服务'
        clean
        mkdir -m 0755 -- "$lib"
        (set -C; printf 'STAFF_DEVICE_SERVER=%s\n' "$server" > "$config")
    else
        verify_install
        stopped
    fi
    trap 'if [[ -n ${tmp:-} ]]; then rm -f -- "$tmp"; fi' EXIT
    publish "$binary" 0755
    publish "$fragment" 0644
    publish "$receipt" 0600
    verify_install
    ctl daemon-reload
    stopped
    echo '文件已安装，服务未启动。复核后执行 ./install.sh start。'
}

start_service() {
    stopped
    ctl enable "$unit"
    ctl start "$unit"
    env -i PATH="$PATH" STAFF_DEVICE_SERVER="$server" "$binary" check
    managed_unit
    has ActiveState=active && has SubState=running && has StatusText=Ready && has UnitFileState=enabled || die '启动未确认或服务降级；请查看 status，勿重试覆盖'
    echo '服务已启动，已启用开机启动。'
}

stop_service() {
    managed_unit
    if has ActiveState=active; then
        has SubState=running && has StatusText=Ready || die '服务不在正常运行状态，请先排查并保留恢复证据'
        # 正常运行时允许有待排空的 FD 和 inventory。只请求原 unit 正常停止。
        ctl stop "$unit"
        managed_unit
    fi
    clean
    if has UnitFileState=enabled; then
        # 不用 disable 移除指向本 unit 的其他、来源不明的链接。
        rm -- "$link"
        ctl daemon-reload
        stopped
    fi
    echo '已停妥，未启用开机启动。'
}

uninstall_files() {
    stopped
    rm -- "$fragment" "$binary" "$config" "$receipt"
    rmdir --ignore-fail-on-non-empty -- "$lib"
    ctl daemon-reload
    echo '已移除已核验的安装文件及配置。未动运行时目录、内核模块或其他文件。'
}

action=${1:---help}
case $action in
    -h|--help) usage; exit 0 ;;
    install)
        [[ $# == 4 && $2 == --server && $4 == --trust-isolated-network ]] || die '请指定 --server HOST:PORT --trust-isolated-network'
        server=$3
        validate_server "$server" ;;
    start|stop|upgrade|uninstall|status) [[ $# == 1 ]] || die '不接受额外参数' ;;
    *) usage >&2; exit 2 ;;
esac
[[ $EUID == 0 ]] || die '只允许在目标宿主本机以 root 运行'
if [[ $action == status ]]; then
    snapshot
    printf '%s\ninventory=%s\n' "$state" "$(inventory_state)"
    exit 0
fi
for dir in /run /etc /etc/systemd "$system" "$wants" /usr /usr/local /usr/local/lib; do
    trusted_dir "$dir"
done
# 只序列化本工具的变更；维护期间不得并行编辑配置、切换服务或部署其他版本。
exec 9< /usr/local/lib
flock -n 9 || die '另一项维护正在进行'
case $action in
    install|start|upgrade) check_platform ;;
esac
case $action in
    install|upgrade) install_files ;;
    start) verify_install; start_service ;;
    stop) verify_install; stop_service ;;
    uninstall) verify_install; uninstall_files ;;
esac
