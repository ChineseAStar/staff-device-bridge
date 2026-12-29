"""User-unit preflight and Bridge launcher. ADB is started ONLY by its own unit."""

import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from existing_adb import SDK, identity, listeners, ready, require


DIGEST = 'c46d072d4b4ba6d2f961ef6d0f01ffc35ed8093f1c263296659ebf56bccfc777'
SYS = Path('/sys/bus/usb/devices')
NODE = '/usr/local/bin/node'


def devices():
    # Check the physical ADB interface and its actual char device without
    # opening it. An empty scan during re-enumeration is NOT a stable fleet.
    found = {}
    for interface in SYS.iterdir():
        name, sep, _ = interface.name.partition(':')
        if not sep or b'INTERFACE=255/66/1' not in (interface / 'uevent').read_bytes().splitlines():
            continue
        device = SYS / name
        physical = str(device.resolve(strict=True))
        require(physical.startswith('/sys/devices/') and '/virtual/' not in physical
                and '/vhci_hcd' not in physical and name not in found)
        bus = int((device / 'busnum').read_bytes())
        number = int((device / 'devnum').read_bytes())
        node = Path(f'/dev/bus/usb/{bus:03}/{number:03}')
        info = node.lstat()
        require(stat.S_ISCHR(info.st_mode) and 1 <= bus <= 255 and 1 <= number <= 127
                and info.st_rdev == os.makedev(189, (bus - 1) * 128 + number - 1)
                and os.access(node, os.R_OK | os.W_OK))
        found[name] = (device.stat().st_ino, interface.stat().st_ino, info.st_rdev, info.st_ino)
    return found


def prepare(expected):
    require(1 <= expected <= 128)
    # Do not poll through permission faults. An operator must recheck the site.
    snapshot = devices()
    require(len(snapshot) == expected)
    for _ in range(6):
        require(not list(listeners()))
        time.sleep(.5)
        require(devices() == snapshot)
    require(not list(listeners()))


def wait_ready(pid):
    for _ in range(15):
        if list(listeners()):
            pin = identity(pid)
            ready(pin)
            return pin
        time.sleep(.5)
    raise ValueError('no listener')


def bridge():
    pid = int(subprocess.check_output(['/usr/bin/systemctl', '--user', 'show', '--property=MainPID',
                                       '--value', 'staff-source-adb.service'], timeout=3))
    pin = wait_ready(pid)
    home = Path(os.environ['STAFF_DEVICE_HOME'])
    require(home.is_absolute() and home.resolve(strict=True) == home and home.is_dir()
            and home.stat().st_uid == os.getuid() and not home.stat().st_mode & 0o077)
    # This profile never initiates TCP ADB connections. Do not silently ignore
    # pre-existing remote registrations or start with an accidental new home.
    for name in ('settings.json', 'access.json', 'admin.json'):
        require(stat.S_ISREG((home / name).lstat().st_mode))
    if 'remotes.json' in os.listdir(home):
        require(stat.S_ISREG((home / 'remotes.json').lstat().st_mode))
        require(json.loads((home / 'remotes.json').read_bytes()) == [])
    adapter = ROOT / 'existing_adb.py'
    server = ROOT.parent / 'node_modules/staff-device-server/dist/main.js'
    require(adapter.is_file() and os.access(adapter, os.X_OK) and server.is_file())
    require(identity(pid) == pin)
    env = dict(HOME=str(Path.home()), PATH='/usr/bin:/bin', LANG='C.UTF-8',
               STAFF_ADB_PIN=':'.join(map(str, pin)))
    os.execve(NODE, [NODE, str(server), '--home', str(home), '--host', '127.0.0.1',
                     '--port', '9528', '--web-port', '9527', '--adb-port', '5037',
                     '--adb-path', str(adapter), '--usbip', '--gnome-automount-guard',
                     '--fastboot-path', '/dev/null'], env)


def main(args):
    require(os.getuid() == os.geteuid() != 0 and SDK.resolve(strict=True) == SDK
            and os.access(SDK, os.X_OK) and hashlib.sha256(SDK.read_bytes()).hexdigest() == DIGEST)
    if len(args) == 2 and args[0] == 'prepare':
        prepare(int(args[1]))
    elif args == ['bridge']:
        bridge()
    else:
        raise ValueError('invalid source operation')


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except Exception:
        sys.exit('Source check failed: verify SDK, USB permissions/count, pinned listener and private configuration')
