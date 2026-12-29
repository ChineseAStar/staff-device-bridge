"""Linux 离线变更预检。只读本地固定文件；现场放行条件见 UPGRADE.md。"""

from contextlib import ExitStack, contextmanager
from hashlib import sha256
import json
import os
from pathlib import PurePosixPath
import re
import stat
import sys


USAGE = """change-check.py upgrade  包目录 清单可信SHA256 当前Server目录
change-check.py rollback 旧包目录 旧清单可信SHA256 当前Server目录 旧版独立暂存目录
使用绝对路径。只检查磁盘；不得据此自动切换。详见 UPGRADE.md。"""
PACKAGES = (
    "staff-device-client-0.3.0.tgz",
    "staff-device-server-0.3.0.tgz",
    "staff-device-usb-linux-amd64.tgz",
)
HEX = r"[0-9a-f]{64}"


class Blocked(Exception):
    pass


def require(ok, reason="记录格式不符"):
    if not ok:
        raise Blocked(reason)


def stamp(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_size,
            info.st_mtime_ns, info.st_ctime_ns)


@contextmanager
def directory(path):
    require(path.anchor == "/" and len(path.parts) > 1 and ".." not in path.parts,
            "须用非根绝对路径，不含 ..")
    with ExitStack() as stack:
        fd = None
        for part in path.parts:  # 也不跟随父目录链接
            fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            stack.callback(os.close, fd)
        before = stamp(os.fstat(fd))
        yield fd
        require(stamp(os.fstat(fd)) == before, "检查期间目录变化")


def chunks(folder, name, limit):
    info = os.stat(name, dir_fd=folder, follow_symlinks=False)
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= limit,
            "需限长非空单链接普通文件")
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    try:
        require(stamp(os.fstat(fd)) == stamp(info), "打开前文件变化")
        left = info.st_size
        while block := os.read(fd, 1 << 20):
            left -= len(block)
            require(left >= 0, "读取时文件增长")
            yield block
        require(not left and stamp(os.fstat(fd)) == stamp(info), "文件变化或读取不完整")
    finally:
        os.close(fd)


def verify(folder, trusted):
    require(re.fullmatch(HEX, trusted), "须提供独立取得的清单 SHA-256")
    raw = b"".join(chunks(folder, "SHA256SUMS", 1024))
    require(sha256(raw).hexdigest() == trusted, "清单与可信摘要不符")
    lines = raw.decode("ascii").split("\n")
    require(len(lines) == 4 and lines[-1] == "", "清单须恰有三行，均以 LF 结束")
    hashes = {}
    for line in lines[:3]:
        digest, _, name = line.partition("  ")
        require(re.fullmatch(HEX, digest) and name in PACKAGES and name not in hashes,
                "清单格式、包名或唯一性不符")
        hashes[name] = digest
    for name in PACKAGES:  # 不使用清单提供的路径
        digest = sha256()
        for block in chunks(folder, name, 1 << 30):
            digest.update(block)
        require(digest.hexdigest() == hashes[name], "包摘要不符：" + name)


def unique_object(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "JSON 有重复键")
    return obj


def invalid_constant(_):
    raise Blocked("JSON 非法数值")


def document(folder, name):
    raw = b"".join(chunks(folder, name, 4 << 20))
    obj = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object,
                     parse_constant=invalid_constant)
    require(isinstance(obj, dict))
    return obj


def drained(home):
    for name in os.listdir(home):
        require(not name.startswith("usb-") and not name.endswith((".pending", ".returning")),
                "存在交接标记或可疑残留，保留现场")
        require(not name.endswith(".tmp"), "存在临时文件，核对是否写入中断")
    data = document(home, "access.json")
    require(data.keys() == {"version", "members", "groups"})
    require(isinstance(data["groups"], list) and isinstance(data["members"], list))
    groups = set()
    for row in data["groups"]:
        require(isinstance(row, dict) and row.keys() == {"name", "targets"})
        name = row["name"]
        require(isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", name)
                and name not in groups, "组名无效或重复")
        require(row["targets"] == [], "组分配未排空或格式错误")
        groups.add(name)

    members = {}
    version = 1
    for row in data["members"]:
        require(isinstance(row, dict))
        key, name = row.get("id"), row.get("name")
        require(isinstance(key, str) and re.fullmatch(HEX, key) and key not in members,
                "成员身份无效或重复")
        require(isinstance(name, str) and re.fullmatch(r"[-A-Za-z0-9_.]{1,64}", name))
        if "group" in row:  # 组成员只引用已排空的组，没有个人 targets
            require(row.keys() == {"id", "name", "group"} and isinstance(row["group"], str)
                    and row["group"] in groups, "组成员引用或字段错误")
        else:
            require(row.get("targets") == [], "个人分配未排空或格式错误")
            extra = row.keys() - {"id", "name", "targets"}
            if extra == {"usbDevices"}:
                require(row["usbDevices"] == [], "混合 USB 分配未排空或格式错误")
                version = 2  # 空数组仍是混合身份
            elif extra:
                require(extra == {"usb"} and row["usb"] is True, "个人接入方式错误")
        members[key] = row
    require(type(data["version"]) is int and data["version"] == version,
            "access.json 版本与混合身份不符")
    return version, groups, members


def check_stage(old, groups, members):
    version, prior_groups, prior_members = drained(old)
    require(version == 1, "此回退预检只接受独立兼容的 v1 暂存目录")
    require(prior_groups <= groups, "暂存中有当前不存在的组")
    # 清空分配仍保留身份审批。逐项比对，不凭显示名或设备数量判断。
    for key, row in prior_members.items():
        require(members.get(key) == row, "暂存中有当前未批准或已变更的身份")
    require(document(old, "admin.json").get("sessions") == [],
            "旧管理会话缺少空数组证明，禁止恢复")


def main(args):
    if args in (["-h"], ["--help"]):
        print(USAGE)
        return 0
    if not ((len(args) == 4 and args[0] == "upgrade") or
            (len(args) == 5 and args[0] == "rollback")):
        print(USAGE)
        return 2

    step = "同批制品"
    try:
        with directory(PurePosixPath(args[1])) as bundle:
            verify(bundle, args[2])
        step = "当前源端"
        current = PurePosixPath(args[3])
        with directory(current) as home:
            version, groups, members = drained(home)
            if args[0] == "rollback":
                step = "旧版暂存"
                stage = PurePosixPath(args[4])
                require(not (stage.is_relative_to(current) or current.is_relative_to(stage)),
                        "不得复用或嵌套当前目录")
                with directory(stage) as old:
                    require(not os.path.samestat(os.fstat(home), os.fstat(old)), "目录未隔离")
                    check_stage(old, groups, members)
                step = "当前源端"
    except Blocked as error:
        print(f"阻断（{step}）：{error}")
        return 1
    except (OSError, ValueError, RecursionError, OverflowError):
        # 路径、文件内容、解析器错误都可能含敏感信息。
        print(f"阻断（{step}）：无法安全读取或解析，检查目录、固定文件及格式")
        return 1

    print(f"仅磁盘检查通过：清单和三包摘要匹配；当前 access.json v{version}，分配为空，不等于撤权。")
    if version == 2:
        print("混合身份仍获批准；禁止 v1 读取当前目录。")
    if args[0] == "rollback":
        print("旧版暂存为 v1，分配及管理会话为空；仍须核对兼容性和撤权历史。")
    print("非部署许可。须人工核对 helper、Server、Host inventory/FD/VHCI、会话及新 Shell。")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
