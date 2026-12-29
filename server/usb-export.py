"""One Linux USB interface, one USB/IP import on stdin/stdout. No listener."""

import ctypes as ct
from contextlib import suppress
import errno
import json
import os
import re
import select
import signal
import socket
import stat
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from struct import pack, unpack, unpack_from


SYSFS = Path('/sys/bus/usb/devices')
MAX_TRANSFER = 1 << 20
MAX_PENDING = 64
MAX_BYTES = 8 << 20
ADB_HEADER = 24
ADB_CHUNK = 16384


class ExportError(Exception):
    """Only fixed diagnostics, never device, peer or subprocess text."""


def require(ok, message):
    if not ok:
        raise ExportError(message)


def options(line):
    require(len(line) <= 8192 and line.endswith(b'\n'), 'invalid configuration')
    cfg = json.loads(line)
    require(isinstance(cfg, dict) and cfg.get('mode') in ('adb', 'fastboot'), 'invalid mode')
    require(isinstance(cfg.get('aliases'), list), 'invalid aliases')
    for value in [cfg.get('serial'), *cfg['aliases']]:
        require(isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_.-]{1,126}', value)
                and not re.fullmatch(r'unknown|0+|emulator-.*', value, re.I), 'invalid identity')
    if 'automount' in cfg:
        require(cfg['automount'] is True, 'invalid desktop guard')
    cfg['aliases'] = set(cfg['aliases']) | {cfg['serial']}
    bus = cfg.get('busId')
    require(isinstance(bus, str) and re.fullmatch(r'[0-7][0-9a-f]{7}', bus)
            and not bus.startswith('00'), 'invalid bus ID')
    if cfg['mode'] == 'adb':
        require(type(cfg.get('port')) is int and 0 < cfg['port'] <= 65535, 'invalid port')
    # A direct recovery may query the list, never launch ADB or detach another owner.
    if cfg.get('unclaimed') is True:
        require(cfg['mode'] == 'adb' and 'transport' not in cfg, 'invalid recovery')
    elif cfg['mode'] == 'adb':
        require(isinstance(cfg.get('adb'), str) and os.path.isabs(cfg['adb'])
                and '\0' not in cfg['adb'], 'invalid adb path')
        require(type(cfg.get('transport')) is int and 0 < cfg['transport'] < 2**53,
                'invalid transport')
    else:
        require('transport' not in cfg, 'unexpected transport')
    if 'shadow' in cfg or 'enumeration' in cfg:
        shadow = cfg.get('shadow')
        require(cfg['mode'] == 'adb' and 'transport' in cfg and cfg.get('unclaimed', False) is False
                and type(shadow) is int and 0 < shadow < 2**53 and shadow != cfg['transport'],
                'invalid shadow')
        usb = cfg.get('usb')
        require(isinstance(usb, str)
                and re.fullmatch(r'[1-9]\d{0,2}-[1-9]\d{0,2}(\.[1-9]\d{0,2}){0,6}', usb, re.ASCII)
                and all(int(n) <= 255 for n in re.split('[-.]', usb)), 'invalid USB source')
        require(isinstance(cfg.get('enumeration'), str)
                and re.fullmatch(r'[1-9][0-9]*(:[1-9][0-9]*){2}', cfg['enumeration']),
                'invalid USB enumeration')
    return cfg


@dataclass(frozen=True)
class Target:
    path: Path
    inode: int
    node: str
    rdev: int
    interface: int
    driver: Path
    endpoints: tuple
    ids: tuple
    packet_size: int


def hex_attr(path, name):
    return int((path / name).read_bytes(), 16)


def locate(cfg):
    # Count aliases before filtering by mode, interface, speed or permissions.
    matches = []
    for path in SYSFS.iterdir():
        if ':' in path.name:
            continue
        try:
            serial = (path / 'serial').read_bytes().removesuffix(b'\n')
        except FileNotFoundError:
            continue
        if serial.decode('utf-8', 'replace') in cfg['aliases']:
            matches.append((path, serial))
    require(len(matches) == 1 and matches[0][1] == cfg['serial'].encode(),
            'USB identity missing or ambiguous')
    path = matches[0][0]
    if 'transport' in cfg:
        # Resolve by identity first, then check the source of the host Shell.
        require(path.name == cfg.get('usb'), 'USB source changed')
    inode = path.stat().st_ino
    bus = int((path / 'busnum').read_bytes())
    dev = int((path / 'devnum').read_bytes())
    major, minor = map(int, (path / 'dev').read_bytes().split(b':'))
    speed = int((path / 'speed').read_bytes())
    require(speed in (480, 5000, 10000, 20000), 'unsupported USB speed')

    # Use only the active sysfs interface and its own endpoint directories.
    proto = 1 if cfg['mode'] == 'adb' else 3
    fields = ('bInterfaceClass', 'bInterfaceSubClass', 'bInterfaceProtocol')
    interfaces = []
    for child in path.iterdir():
        if child.name.startswith(path.name + ':'):
            signature = tuple(hex_attr(child, k) for k in fields)
            if signature in ((0xff, 0x42, 1), (0xff, 0x42, 3)):
                interfaces.append((child, signature[2]))
    require(len(interfaces) == 1 and interfaces[0][1] == proto, 'USB interface missing or ambiguous')
    iface = interfaces[0][0]
    number = hex_attr(iface, 'bInterfaceNumber')
    require(0 <= number < 32 and hex_attr(iface, 'bAlternateSetting') == 0
            and hex_attr(iface, 'bNumEndpoints') == 2, 'unsupported USB interface')
    packet_size = 512 if speed == 480 else 1024
    endpoints = []
    for ep in iface.glob('ep_*'):
        addr = hex_attr(ep, 'bEndpointAddress')
        require(1 <= (addr & 0x7f) <= 15 and hex_attr(ep, 'bmAttributes') == 2
                and hex_attr(ep, 'wMaxPacketSize') == packet_size,
                'unsupported USB endpoint')
        endpoints.append(addr)
    require(len(endpoints) == 2 and {ep >> 7 for ep in endpoints} == {0, 1},
            'expected bulk IN and OUT')
    ids = tuple(hex_attr(path, k) for k in ('idVendor', 'idProduct', 'bcdDevice'))
    node = f'/dev/bus/usb/{bus:03}/{dev:03}'
    rdev = os.makedev(major, minor)
    if 'enumeration' in cfg:
        info = os.lstat(node)
        require(stat.S_ISCHR(info.st_mode) and info.st_rdev == rdev
                and f'{inode}:{iface.stat().st_ino}:{info.st_ino}' == cfg['enumeration'],
                'USB enumeration changed')
    return Target(path, inode, node, rdev, number, iface / 'driver', tuple(sorted(endpoints)),
                  ids, packet_size)


def check_unlisted(cfg, target):
    # Recheck the live list on both sides of the claim. The tracker event
    # may still be queued, and an idle interface can belong to a detached row.
    if os.environ.get('STAFF_ADB_PIN'):
        # No transport, so this path doesn't run Adb.backend(). Use the same
        # pinned client for the list, including the last check before claim.
        require(os.path.isabs(cfg['adb']) and cfg['adb'].endswith('/linux-source/existing_adb.py'),
                'invalid managed client')
        data = subprocess.run([cfg['adb'], '-P', str(cfg['port']), 'staff-list'],
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, timeout=4, check=True).stdout
        header = b'List of devices attached\n'
        require(data.startswith(header), 'invalid adb device list')
        data = data[len(header):]
    else:
        data = read_list(cfg['port'])
    usb = 'usb:' + target.path.name
    for line in data.decode().splitlines():
        row = line.split()
        if row:
            require(row[0] not in cfg['aliases'] and usb not in row, 'adb device already listed')


def read_list(port):
    with socket.create_connection(('127.0.0.1', port), timeout=1) as sock:
        sock.sendall(b'000ehost:devices-l')
        with sock.makefile('rb') as stream:
            header = stream.read(8)
            require(re.fullmatch(rb'OKAY[0-9a-fA-F]{4}', header), 'invalid adb device list')
            size = int(header[4:], 16)
            data = stream.read(size)
            require(len(data) == size, 'incomplete adb device list')
    return data


class Adb:
    def __init__(self, cfg):
        self.cfg = cfg
        self.transport = str(cfg['transport'])
        self.conflict = False
        self.monitored = False
        self.env = os.environ.copy()
        for key in ('ANDROID_SERIAL', 'ADB_SERVER_SOCKET', 'ANDROID_ADB_SERVER_ADDRESS'):
            self.env.pop(key, None)
        version = re.match(rb'Android Debug Bridge version 1\.0\.(\d+)', self.run('version'))
        require(version, 'unknown adb version')
        self.version = int(version[1])
        # Some LIBUSB daemons expose DETACHED as unknown in both long lists.
        # Select by *daemon*, not CLI, before detaching. Never infer a state
        # from that version: require a continuous, matching typed tracker.
        self.proto = 'shadow' not in cfg and self.backend()
        self.monitored = 'shadow' in cfg or self.proto

    def command(self, *args):
        port = self.cfg['port']
        if args != ('version',):
            # The CLI can start or replace a missing/incompatible daemon. Fail closed first.
            with socket.create_connection(('127.0.0.1', port), timeout=1) as sock:
                sock.sendall(b'000chost:version')
                with sock.makefile('rb') as stream:
                    reply = stream.read(12)
                require(reply[:8] == b'OKAY0004' and len(reply) == 12
                        and int(reply[8:], 16) == self.version, 'adb server mismatch')
        return [self.cfg['adb'], '-H', '127.0.0.1', '-P', str(port), *args]

    def execute(self, cmd):
        if self.monitored:
            self.observe()  # Also after the server check, just before a targeted command.
            if cmd[-1] == 'attach':
                require(self.tracked == 'detached', 'adb transport changed')
                self.attaching = True
        require(not self.cfg.get('revoked'), 'adb handoff revoked')
        if cmd[-1] == 'detach' and self.cfg.get('automount'):
            require(desktop_connected(), 'desktop protection lost')
        return subprocess.run(cmd, env=self.env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, timeout=4, check=True).stdout

    def run(self, *args):
        return self.execute(self.command(*args))

    def watch(self, sock):
        # Never reconnect: identical transport numbers on a new daemon prove nothing.
        self.tracker = sock
        self.tracked = None
        self.attaching = False
        sock.sendall(b'001dhost:track-devices-proto-text' if self.proto
                     else b'0014host:track-devices-l')
        sock.setblocking(False)
        self.observe()

    def observe(self, detaching=False):
        # Drain *every* queued snapshot, not just the latest. Bound both the
        # initial handshake and the device -> [offline] -> detached transition.
        require(not self.conflict and not self.cfg.get('revoked'), 'adb observation lost')
        self.conflict = True
        # A successful detach is not enough to authorize a return. Allow the
        # terminal tracker frame the same bounded wait as a CLI response.
        deadline = time.monotonic() + (4 if detaching else 1)
        pending = bytearray()
        for _ in range(64):
            try:
                data = self.tracker.recv(16384)
            except BlockingIOError:
                if not pending and self.tracked and (not detaching or self.tracked == 'detached'):
                    require(not self.cfg.get('revoked'), 'adb handoff revoked')
                    self.conflict = False
                    return
                left = deadline - time.monotonic()
                require(left > 0 and select.select([self.tracker], [], [], left)[0],
                        'incomplete adb tracker')
                continue
            require(data, 'adb tracker closed')
            pending.extend(data)
            if self.tracked is None:
                if len(pending) < 8:
                    continue
                require(pending[:4] == b'OKAY', 'invalid adb tracker')
                del pending[:4]
                self.tracked = ''
            while len(pending) >= 4:
                require(re.fullmatch(rb'[0-9a-fA-F]{4}', pending[:4]), 'invalid adb tracker')
                end = 4 + int(pending[:4], 16)
                if len(pending) < end:
                    break
                lines = pending[4:end].decode().splitlines()
                state = self.proto_state(lines) if self.proto else self.pair(lines)
                del pending[:end]
                if self.attaching:
                    require(state != 'detached' or self.tracked == 'detached', 'adb detached again')
                elif detaching and self.tracked != 'detached':
                    require(state in (self.tracked, 'offline', 'detached'),
                            'unexpected adb detach state')
                else:
                    require(state == (self.tracked or 'device'), 'adb transport changed')
                self.tracked = state
        raise ExportError('adb tracker overflow')

    def proto_state(self, lines):
        # Accept only the flat, unescaped text profile emitted by this ADB.
        # Never skip a malformed record: it could hide another claimant.
        cfg = self.cfg
        usb = 'usb:' + cfg['usb']
        result = fields = None
        for line in lines:
            if fields is None:
                require(line == 'device {', 'invalid adb proto record')
                fields = {}
            elif line == '}':
                serial = fields.get('serial')
                path = fields.get('bus_address')
                transport = fields.get('transport_id')
                require(serial and transport, 'incomplete adb proto record')
                if serial in cfg['aliases'] or path == usb or transport == self.transport:
                    state = fields.get('state')
                    require(result is None and serial == cfg['serial'] and path == usb
                            and transport == self.transport and fields.get('connection_type') == 'USB'
                            and state in ('DEVICE', 'OFFLINE', 'DETACHED', 'AUTHORIZING', 'CONNECTING'),
                            'adb proto transport mismatch')
                    result = state.lower()
                fields = None
            else:
                match = re.fullmatch(r'  ([a-z_]+): (.+)', line)
                require(match and match[1] not in fields, 'invalid adb proto field')
                key, value = match.groups()
                if key in ('serial', 'bus_address', 'product', 'model', 'device'):
                    require(re.fullmatch(r'"[^"\\\x00-\x1f]*"', value), 'invalid adb proto string')
                    fields[key] = value[1:-1]
                elif key in ('state', 'connection_type'):
                    require(re.fullmatch(r'[A-Z_]+', value), 'invalid adb proto state')
                    fields[key] = value
                else:
                    require(key in ('transport_id', 'negotiated_speed', 'max_speed')
                            and re.fullmatch(r'[1-9][0-9]*', value), 'invalid adb proto number')
                    fields[key] = value
        require(result and fields is None, 'adb proto device missing')
        return result

    def pair(self, lines):
        # Count malformed claims too, including a transport on an unrelated serial.
        cfg = self.cfg
        usb = 'usb:' + cfg['usb']
        original = 'transport_id:' + self.transport
        shadow = 'transport_id:' + str(cfg['shadow'])
        states = {}
        for line in lines:
            row = line.split()
            if not row or (row[0] not in cfg['aliases'] and usb not in row and not any(
                    re.sub(r'^transport_id:0+', 'transport_id:', v) in (original, shadow)
                    for v in row)):
                continue
            fields = row[2:]
            ids = [v for v in fields if v.startswith('transport_id:')]
            require(len(row) >= 4 and row[0] == cfg['serial'] and usb in fields
                    and len(ids) == 1 and ids[0] in (original, shadow) and ids[0] not in states
                    and len({v.partition(':')[0] for v in fields}) == len(fields)
                    and all(v in (usb, ids[0]) or re.fullmatch(
                        r'(product|model|device):[\w.:/-]{1,96}', v, re.ASCII) for v in fields),
                    'adb transport mismatch')
            states[ids[0]] = row[1]
        require(states.get(shadow) == 'detached' and states.get(original) in
                ('device', 'detached', 'offline', 'authorizing', 'connecting'),
                'adb pair changed')
        return states[original]

    def state(self, target):
        if not self.monitored:
            return self.list_state(target)
        self.observe()
        try:
            state = self.list_state(target)
            self.observe()
            if self.proto and state == 'unknown' and self.tracked == 'detached':
                return 'detached'
            require(state == self.tracked, 'adb tracker mismatch')
            return state
        except (OSError, ExportError, UnicodeError, subprocess.SubprocessError):
            self.conflict = True
            raise

    def backend(self):
        status = self.run('server-status').splitlines()
        require([v for v in status if v.startswith(b'usb_backend:')] == [b'usb_backend: LIBUSB'],
                'LIBUSB required')
        versions = [v for v in status if v.startswith(b'version:')]
        require(len(versions) <= 1, 'ambiguous adb server version')
        return versions == [b'version: "35.0.2"']

    def list_state(self, target):
        legacy = self.backend()
        if 'shadow' not in self.cfg and legacy != self.proto:
            self.conflict = True
            raise ExportError('adb backend changed')
        usb = 'usb:' + target.path.name
        transport = 'transport_id:' + self.transport
        lines = self.run('devices', '-l').decode().splitlines()
        require(lines and lines[0] == 'List of devices attached', 'invalid adb device list')
        if 'shadow' in self.cfg:
            require(target.path.name == self.cfg['usb'], 'USB source changed')
            return self.pair(lines[1:])
        matches = []
        for line in lines[1:]:
            row = line.split()
            if row and (row[0] in self.cfg['aliases'] or usb in row or any(
                    re.sub(r'^transport_id:0+', 'transport_id:', v) == transport for v in row)):
                matches.append(row)
        require(matches, 'adb identity missing')
        row = matches[0]
        if not (len(matches) == 1 and len(row) >= 4 and row[0] == self.cfg['serial']
                and [v for v in row[2:] if v.startswith('usb:')] == [usb]
                and [v for v in row[2:] if v.startswith('transport_id:')] == [transport]):
            # Even a brief overlap after detach invalidates our right to attach.
            # Unlike a missing row or failed poll, this is positive evidence.
            self.conflict = True
            raise ExportError('adb transport mismatch')
        if self.proto:
            fields = row[2:]
            require(len({v.partition(':')[0] for v in fields}) == len(fields)
                    and all(v in (usb, transport) or re.fullmatch(
                        r'(product|model|device):[\w.:/-]{1,96}', v, re.ASCII) for v in fields),
                    'invalid adb device row')
        return row[1]

    def verify(self, target, fd=None):
        # Loss of any of the three inodes ends the exception for this handoff.
        self.observe()
        self.conflict = True
        require(locate(self.cfg) == target, 'USB identity changed')
        if fd is not None:
            require(str(os.fstat(fd).st_ino) == self.cfg['enumeration'].split(':')[2]
                    and target.driver.readlink().name == 'usbfs', 'USB owner changed')
        self.conflict = False
        self.observe()

    def announce_attach(self):
        # Keep the parent's tracker in sync even if USB stdout is backed up.
        # A dead parent's pipe cannot acknowledge; retain normal exit cleanup.
        if self.cfg.get('attaching'):
            return
        require(not self.cfg.get('revoked'), 'adb handoff revoked')
        self.cfg['attaching'] = False
        try:
            os.write(2, b'ADB-ATTACH-PROTO\n' if self.proto else b'ADB-ATTACH\n')
        except (BrokenPipeError, ConnectionResetError):
            return
        until = time.monotonic() + 1
        while not self.cfg.get('attaching'):
            require(not self.cfg.get('revoked') and time.monotonic() < until,
                    'adb handoff not acknowledged')
            time.sleep(.01)

    def restore(self, target):
        # Only this enumeration and the transport we detached may be reattached.
        # An attach acknowledgement precedes authentication, sometimes by seconds.
        deadline = time.monotonic() + 6
        acknowledged = False
        attach_at = 0
        failure = 'unconfirmed'
        while not self.cfg.get('revoked') and time.monotonic() < deadline:
            was_free = failure == 'detached'
            failure = 'unconfirmed'
            try:
                if self.monitored:
                    self.verify(target)
                elif target.path.stat().st_ino != target.inode:
                    return  # A new enumeration belongs to discovery.
                if self.monitored or locate(self.cfg) == target:
                    state = self.state(target)
                    if state != 'detached':
                        # A later detach may belong to somebody else. Only observe.
                        attach_at = deadline
                    if state == 'device':
                        if (self.run('-t', self.transport, 'shell', 'echo', 'ok').strip() == b'ok'
                                and locate(self.cfg) == target and self.state(target) == 'device'):
                            return
                    elif state == 'unauthorized':
                        break
                    elif state == 'detached':
                        # Check the server before the last USB check. A transient
                        # failure here hasn't sent anything to the transport.
                        cmd = None
                        if not self.conflict and was_free and attach_at <= time.monotonic() < deadline:
                            cmd = self.command('-t', self.transport, 'attach')
                        require(locate(self.cfg) == target, 'USB identity changed')
                        # Require two successive idle polls. A local probe can claim
                        # the interface just after our export handle closes.
                        if self.conflict:
                            failure = 'unconfirmed'
                        elif target.driver.is_symlink():
                            # The ACK does not prove who holds the interface or that ADB is usable.
                            failure = 'acknowledged' if acknowledged else 'busy'
                        elif cmd and time.monotonic() < deadline:
                            # A failed libusb attach can leave a detached transport
                            # whose next attach falsely succeeds. Only retry an ACK.
                            attach_at = deadline
                            self.announce_attach()
                            if 'shadow' not in self.cfg:
                                require(self.state(target) == 'detached', 'adb transport changed')
                            require(time.monotonic() < deadline and locate(self.cfg) == target
                                    and not target.driver.is_symlink(), 'USB source changed')
                            self.execute(cmd)
                            if not acknowledged:
                                acknowledged = True
                                # Never replay on a transport using opaque text state.
                                if not self.proto:
                                    attach_at = time.monotonic() + 2
                        else:
                            failure = 'detached'
            except (OSError, ExportError, subprocess.SubprocessError):
                if self.monitored:
                    self.conflict = True
                    break
                # A reset can briefly hide the node or the tracker row. Check the
                # original identity again on the next poll, not just the port.
                if not target.path.exists():
                    return
            time.sleep(.2)
        raise ExportError('adb restore not confirmed: ' + failure)


def usb_string(text):
    data = text.encode('utf-16le')
    return bytes((len(data) + 2, 3)) + data


def descriptors(cfg, target):
    # Present a high-speed USB 2.0 device, even for a SuperSpeed source. No IAD,
    # other functions, host paths, companion descriptors or physical bus numbers.
    adb = cfg['mode'] == 'adb'
    device = pack('<BBH4B3H4B', 18, 1, 0x200, 0, 0, 0, 64, *target.ids, 1, 2, 3, 1)
    config = bytes((9, 2, 32, 0, 1, 1, 0, 0x80, 50,
                    9, 4, 0, 0, 2, 0xff, 0x42, 1 if adb else 3, 4))
    for ep in target.endpoints:
        config += pack('<4BHB', 7, 5, ep, 2, 512, 0)
    return {0x100: device, 0x200: config, 0x300: b'\x04\x03\x09\x04',
            0x301: usb_string('Android'), 0x302: usb_string('Android'),
            0x303: usb_string(cfg['serial']), 0x304: usb_string('ADB Interface' if adb else 'Fastboot')}


# Linux usbdevice_fs.h. Keep the URB and buffer at stable addresses until reap
# or close. Blocking poll on usbfs lets UNLINK and EOF interrupt even idle INs.
class Urb(ct.Structure):
    _fields_ = [('type', ct.c_ubyte), ('endpoint', ct.c_ubyte), ('status', ct.c_int),
                ('flags', ct.c_uint), ('buffer', ct.c_void_p), ('length', ct.c_int),
                ('actual', ct.c_int), ('start_frame', ct.c_int), ('stream_id', ct.c_uint),
                ('error_count', ct.c_int), ('signr', ct.c_uint), ('context', ct.c_void_p)]


class BulkTransfer(ct.Structure):
    _fields_ = [('endpoint', ct.c_uint), ('length', ct.c_uint), ('timeout_ms', ct.c_uint),
                ('buffer', ct.c_void_p)]


BULK = 0xc0005502 | ct.sizeof(BulkTransfer) << 16
DROP_PRIVILEGES = 0x4004551e
CLAIM_INTERFACE = 0x8004550f
RELEASE_INTERFACE = 0x80045510
SUBMIT_URB = 0x8000550a | ct.sizeof(Urb) << 16
DISCARD_URB = 0x550b
REAP_URB = 0x4000550d | ct.sizeof(ct.c_void_p) << 16
libc = ct.CDLL(None, use_errno=True)


def ioctl(fd, request, arg):
    result = libc.ioctl(fd, ct.c_ulong(request), ct.byref(arg))
    if result < 0:
        raise OSError(ct.get_errno(), 'usbfs')
    return result


class Export:
    def __init__(self, cfg, target, fd, stopped, watcher=None):
        self.stopped = stopped
        self.watcher = watcher
        self.cfg, self.target, self.fd = cfg, target, fd
        self.bus = cfg['busId'].encode()
        self.devid = int(self.bus, 16)
        self.desc = descriptors(cfg, target)
        self.fastboot = cfg['mode'] == 'fastboot'
        self.awaiting_response = False
        self.adb_out = bytearray()
        self.fragments = set()
        self.adb_until = None
        self.writing_adb = False
        self.last_write = set()
        self.pending = {}
        self.output = bytearray()

    def import_device(self, request):
        require(request == pack('!HHI32s', 0x111, 0x8003, 0, self.bus), 'invalid USB/IP import')
        self.output += pack('!HHI', 0x111, 3, 0)
        self.output += pack('!256s32sIIIHHH6B', b'/usb/' + self.bus, self.bus,
                            self.devid >> 16, self.devid & 0xffff, 3, *self.target.ids,
                            0, 0, 0, 1, 1, 1)

    def reply(self, cmd, seq, status, count=0, data=b''):
        self.output += pack('!5IiI20x', cmd, seq, 0, 0, 0, status, count)
        self.output += data

    def control(self, setup, direction, size):
        # Emulate enumeration locally. No physical control transfers, even resets.
        kind, req, value, index, length = unpack('<BBHHH', setup)
        if direction != kind >> 7 or size != length:
            return None
        if (kind, req) == (0x80, 6):
            return self.desc.get(value)
        if req == 0 and kind in (0x80, 0x81, 0x82):
            return bytes(2)
        if (kind, req) == (0x80, 8):
            return b'\x01'
        if (kind, req) == (0x81, 10) and index == 0:
            return b'\0'
        if size == 0 and ((kind, req) == (0, 5) or (kind, req, value) == (0, 9, 1)
                          or (kind, req, value, index) == (1, 11, 0, 0)
                          or ((kind, req, value) == (2, 1, 0) and index in self.target.endpoints)):
            return b''
        return None

    def adb_write(self, seq, ep, data):
        # Stock ADB waits for each USB completion before sending the next
        # fragment. Acknowledge buffering, not physical delivery, until the
        # last one. Losing that ACK must not strand a header on the phone.
        packet = self.adb_out
        if not data:  # Aligned payloads already got their physical ZLP below.
            require(not packet, 'unexpected ADB zero packet')
            return
        if not packet:
            self.last_write.clear()
            require(len(data) == ADB_HEADER, 'expected ADB header')
            command, _, _, length, _, magic = unpack('<6I', data)
            require(command ^ magic == 0xffffffff and length <= MAX_TRANSFER, 'invalid ADB header')
        else:
            # A restarted ADB can open the same virtual node. Never splice
            # a new connection header into a buffered command.
            if len(data) == ADB_HEADER and data[:4] == b'CNXN':
                command, version, _, banner, _, magic = unpack('<6I', data)
                restarted = (command ^ magic == 0xffffffff and version >> 24 == 1
                             and 0 < banner <= 4096)
                require(not restarted, 'ADB restarted during write')
            length = unpack_from('<I', packet, 12)[0]
            require(len(packet) + len(data) <= ADB_HEADER + length, 'oversized ADB payload')
        packet.extend(data)
        if len(packet) < ADB_HEADER + length:
            require(len(self.fragments) < MAX_PENDING, 'too many ADB fragments')
            self.fragments.add(seq)
            self.adb_until = time.monotonic() + 5
            return

        self.commit_adb(ep, packet, length)
        self.adb_out = bytearray()
        # A cancellation can arrive during a synchronous USB write. Until
        # the next packet, an UNLINK of this one still ends the import.
        self.last_write = self.fragments | {seq}
        self.fragments.clear()
        self.adb_until = None

    def commit_adb(self, ep, packet, length):
        # Header and body are separate USB transfers. Admit just one complete
        # packet while authorized. Finish that packet locally, without waiting
        # for the network or replaying a write on an ambiguous completion.
        buf = (ct.c_ubyte * len(packet)).from_buffer(packet)

        def write(start, size):
            # Stop on a stalled transfer, not just a slow but progressing link.
            # Once revoked only this in-flight packet gets a short grace period.
            nonlocal finish_by
            if finish_by is None and self.stopped():
                require(self.writing_adb, 'ADB export stopped')
                finish_by = time.monotonic() + 1
            timeout = 1000 if finish_by is None else int((finish_by - time.monotonic()) * 1000)
            require(timeout > 0, 'ADB write timeout')
            request = BulkTransfer(ep, size, timeout, ct.addressof(buf) + start)
            self.writing_adb = True
            require(ioctl(self.fd, BULK, request) == size, 'short ADB write')

        finish_by = None
        write(0, ADB_HEADER)
        # Bound each contiguous usbfs allocation independently of packet size.
        for offset in range(0, length, ADB_CHUNK):
            write(ADB_HEADER + offset, min(ADB_CHUNK, length - offset))
        if length and length % self.target.packet_size == 0:
            write(0, 0)
        self.writing_adb = False

    def bulk(self, seq, ep, flags, size, data):
        require(ep in self.target.endpoints, 'invalid endpoint')
        queued = sum(u.length for u in self.pending.values()) + len(self.adb_out)
        require(len(self.pending) < MAX_PENDING and queued + size <= MAX_BYTES, 'USB queue full')
        if not self.fastboot and ep < 0x80:
            self.adb_write(seq, ep, data)
            self.reply(3, seq, 0, size)
            return
        if self.fastboot:
            # One short command packet, no continuation, download or private command.
            if ep & 0x80:
                require(self.awaiting_response and size >= 4, 'unexpected Fastboot read')
            else:
                require(not self.awaiting_response and 0 < size <= 64
                        and re.fullmatch(rb'getvar:[\w.][\w.:-]*|reboot(?:-bootloader|-fastboot)?', data),
                        'Fastboot command denied')
                self.awaiting_response = True
        urb = Urb(type=3, endpoint=ep, length=size)
        urb.data = ct.create_string_buffer(data, max(1, size))
        urb.buffer = ct.addressof(urb.data)
        urb.flags = flags & (1 if ep & 0x80 else 0x40)  # SHORT_NOT_OK / ZERO_PACKET only
        urb.cancelled = False
        self.pending[seq] = urb
        ioctl(self.fd, SUBMIT_URB, urb)

    def unlink(self, seq, original):
        urb = self.pending.get(original)
        if not urb or urb.cancelled:
            self.reply(4, seq, 0)
            return
        try:
            ioctl(self.fd, DISCARD_URB, urb)
        except OSError as exc:
            if exc.errno != errno.EINVAL:  # Already completed, not reaped yet.
                raise
        urb.cancelled = True
        self.reply(4, seq, -errno.ECONNRESET)

    def reap(self):
        address = ct.c_void_p()
        ioctl(self.fd, REAP_URB, address)
        seq = next(s for s, u in self.pending.items() if ct.addressof(u) == address.value)
        urb = self.pending.pop(seq)
        if urb.cancelled:
            return
        require(0 <= urb.actual <= urb.length, 'invalid USB completion')
        data = urb.data[:urb.actual] if urb.endpoint & 0x80 else b''
        if self.fastboot:
            require(urb.status == 0, 'Fastboot transfer failed')
            if urb.endpoint & 0x80:
                require(data[:4] in (b'INFO', b'TEXT', b'OKAY', b'FAIL'), 'bad Fastboot response')
                self.awaiting_response = data[:4] in (b'INFO', b'TEXT')
            else:
                require(urb.actual == urb.length, 'short Fastboot write')
        self.reply(3, seq, urb.status, urb.actual, data)

    def request(self, frame):
        cmd, seq, devid, direction, number, flags, size, _, packets = unpack_from('!9I', frame)
        require(devid == self.devid and seq not in self.pending and seq not in self.fragments,
                'invalid USB/IP request')
        if cmd == 2:
            # An active read cancelled mid-packet can signal a client exit.
            # Unrelated late UNLINKs still get their normal response.
            urb = self.pending.get(flags)
            interrupted = flags in self.fragments or (urb and not urb.cancelled)
            self.unlink(seq, flags)  # CMD_UNLINK carries the original seqnum here.
            if flags in self.last_write or (self.adb_out and interrupted):
                with suppress(OSError):  # Best effort before dropping this import.
                    os.write(1, self.output)
                raise ExportError('ADB write cancelled')
            return 48
        require(cmd == 1 and direction in (0, 1) and number < 16 and size <= MAX_TRANSFER
                and packets in (0, 0xffffffff), 'unsupported USB/IP transfer')
        if not direction and len(frame) < 48 + size:
            return 48 + size
        if number:
            self.bulk(seq, number | direction << 7, flags, size, bytes(frame[48:]))
        else:
            require(not self.adb_out or direction, 'ADB setup during write')
            result = self.control(frame[40:48], direction, size)
            data = (result or b'')[:size]
            self.reply(3, seq, -errno.EPIPE if result is None else 0, len(data), data)
        return 48

    def drain_adb(self):
        # A disconnect can split an ADB reply between its header and payload.
        # Don't leave that payload for the next host to interpret as a header.
        # Only read the old session's bulk IN, while we still own this interface.
        if self.fastboot:
            return
        for urb in self.pending.values():
            if not urb.cancelled:
                try:
                    ioctl(self.fd, DISCARD_URB, urb)
                except OSError as exc:
                    if exc.errno != errno.EINVAL:  # Completion may already be queued.
                        raise
        buf = ct.create_string_buffer(65536)
        endpoint = next(ep for ep in self.target.endpoints if ep & 0x80)
        request = BulkTransfer(endpoint, len(buf), 40, ct.addressof(buf))
        until = time.monotonic() + .2
        while time.monotonic() < until:
            try:
                ioctl(self.fd, BULK, request)
            except OSError as exc:
                if exc.errno == errno.ETIMEDOUT:  # Quiet endpoint.
                    return
                raise

    def serve(self):
        poll = select.poll()
        if self.watcher:
            poll.register(self.watcher.tracker, select.POLLIN | select.POLLRDHUP)
        os.set_blocking(1, False)
        frame = bytearray()
        need = 40
        # A receiver close can arrive on the control channel before this
        # stream was registered. Bound IMPORT only, never an idle session.
        import_until = time.monotonic() + 30
        frame_until = None
        verify_at = time.monotonic() + 1
        os.write(2, b'READY\n')
        while not self.stopped():
            # Backpressure both producers. Keep hangup detection even with blocked stdout.
            paused = len(self.output) >= MAX_TRANSFER
            poll.register(0, select.POLLRDHUP | (0 if paused else select.POLLIN))
            poll.register(1, select.POLLOUT if self.output else 0)
            poll.register(self.fd, 0 if paused else select.POLLOUT)
            events = dict(poll.poll(1000))
            if self.stopped():  # Includes pipe hangup, even while output is blocked.
                return
            require(not events.get(self.fd, 0) & (select.POLLHUP | select.POLLERR | select.POLLNVAL),
                    'USB disconnected')
            if need == 40 and time.monotonic() >= import_until:
                raise ExportError('USB/IP import timed out')
            if frame_until is not None and time.monotonic() >= frame_until:
                raise ExportError('incomplete USB/IP frame timed out')
            if self.adb_until is not None and time.monotonic() >= self.adb_until:
                raise ExportError('incomplete ADB write timed out')
            if self.watcher and self.watcher.tracker.fileno() in events:
                self.watcher.observe()
            if time.monotonic() >= verify_at:
                if self.watcher:
                    self.watcher.verify(self.target, self.fd)
                else:
                    require(locate(self.cfg) == self.target, 'USB identity changed')
                verify_at = time.monotonic() + 1
            if 1 in events:
                if not events[1] & select.POLLOUT:
                    return
                del self.output[:os.write(1, self.output)]
            if self.fd in events:
                self.reap()
            if 0 in events:
                chunk = os.read(0, need - len(frame))
                if not chunk:
                    return
                frame.extend(chunk)
                if len(frame) == need:
                    if need == 40:
                        self.import_device(frame)
                        need = 48
                    else:
                        need = self.request(frame)
                    if need == 48:
                        frame.clear()
                # A stall may precede the first complete OUT, including part
                # of the USB/IP header. A quiet *complete* frame is fine.
                if not self.fastboot:
                    frame_until = time.monotonic() + 5 if frame else None
                    if need > 48 and self.adb_out:  # Progress reading the OUT body.
                        self.adb_until = frame_until


def desktop_connected():
    # No unsolicited replies. Readability between requests means EOF or
    # unexpected input. Neither condition permits a new physical operation.
    return not select.select([3], [], [], 0)[0]


def check_desktop():
    # Only the local parent owns fd 3. Never accept a guard acknowledgement
    # from the USB/IP peer, a tracker, or an existing desktop inhibitor.
    require(os.write(3, b'?') == 1 and select.select([3], [], [], 3)[0]
            and os.read(3, 1) == b'+', 'desktop protection unavailable')


def main():
    cfg = options(sys.stdin.buffer.raw.readline(8193))
    stopping = False

    def stop(signum, *_):
        # Don't interrupt detach between the server action and the cleanup guard.
        nonlocal stopping
        # A terminal hangup requests normal cleanup. Only the parent's
        # explicit veto permanently disallows another targeted command.
        if signum == signal.SIGUSR1:
            if 'attaching' in cfg:
                cfg['attaching'] = True
            return
        if signum == signal.SIGUSR2 and 'transport' in cfg:
            cfg['revoked'] = True
        stopping = True

    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGUSR1, signal.SIGUSR2):
        signal.signal(sig, stop)
    # A revoked request can lose its pipe while we are checking the local server.
    parent = select.poll()
    parent.register(0, select.POLLRDHUP)
    parent.register(1, 0)
    if stopping or parent.poll(0):
        return
    if cfg.get('automount'):
        check_desktop()
    target = locate(cfg)
    adb = Adb(cfg) if 'transport' in cfg else None
    monitored = adb and adb.monitored
    tracker = export = None
    detached = claimed = False
    fd = os.open(target.node, os.O_RDWR | os.O_CLOEXEC | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        require(stat.S_ISCHR(info.st_mode) and info.st_rdev == target.rdev, 'wrong USB node')
        # Restrict even implicit usbfs claims to this interface on this fd only.
        ioctl(fd, DROP_PRIVILEGES, ct.c_uint(1 << target.interface))
        if monitored:
            if adb.proto:
                # Pin all three inodes for this single transport before the
                # tracker handshake; verify the pathname against the opened fd.
                cfg['enumeration'] = f'{target.inode}:{target.driver.parent.stat().st_ino}:{info.st_ino}'
            tracker = socket.create_connection(('127.0.0.1', cfg['port']), timeout=1)
            adb.watch(tracker)
            require(adb.state(target) == 'device', 'adb device not online')
            adb.verify(target, fd)
            if stopping or parent.poll(0):
                return
            serial = adb.run('-t', adb.transport, 'shell', 'getprop', 'ro.serialno')
            expected = cfg['serial'].encode()
            require(serial in (expected, expected + b'\n', expected + b'\r\n'), 'adb serial mismatch')
        if adb:
            require(adb.state(target) == 'device', 'adb device not online')
        if adb and cfg.get('automount'):
            check_desktop()
        if monitored:
            cmd = adb.command('-t', adb.transport, 'detach')
            adb.verify(target, fd)
        else:
            require(locate(cfg) == target, 'USB identity changed')
        if stopping or parent.poll(0):
            return
        if adb:
            if monitored:
                # Only a confirmed transition grants permission to restore, never a timeout.
                adb.execute(cmd)
                adb.observe(detaching=True)
            else:
                try:
                    adb.run('-t', adb.transport, 'detach')
                    detached = True
                except subprocess.TimeoutExpired:
                    detached = True  # Outcome unknown; check before restoring, never replay.
                    raise
            require(adb.state(target) == 'detached', 'adb detach not confirmed')
            require(locate(cfg) == target, 'USB identity changed')
            detached = True
            if stopping or parent.poll(0):
                return
        if cfg.get('unclaimed'):
            check_unlisted(cfg, target)
        # A local USB probe may hold a freshly enumerated interface briefly.
        # Wait only for this handle, never detach a driver or retry a command.
        until = time.monotonic() + 6
        while True:
            if cfg.get('automount'):
                check_desktop()
                if stopping or parent.poll(0):
                    return
                if monitored:
                    adb.verify(target)
                else:
                    require(locate(cfg) == target, 'USB identity changed')
                if cfg.get('unclaimed'):
                    check_unlisted(cfg, target)
                if stopping or parent.poll(0):
                    return
                require(desktop_connected(), 'desktop protection lost')
            try:
                ioctl(fd, CLAIM_INTERFACE, ct.c_uint(target.interface))
                claimed = True
                break
            except OSError as exc:
                if exc.errno == errno.EBUSY and cfg.get('unclaimed'):
                    raise ExportError('USB interface busy') from None
                if exc.errno != errno.EBUSY or time.monotonic() >= until:
                    raise
                if stopping or parent.poll(150):
                    return
                if monitored:
                    adb.verify(target)
                else:
                    require(locate(cfg) == target, 'USB identity changed')
        if monitored:
            require(adb.state(target) == 'detached', 'adb transport changed')
            adb.verify(target, fd)
        else:
            require(locate(cfg) == target, 'USB identity changed')
        if cfg.get('unclaimed'):
            check_unlisted(cfg, target)
        if cfg.get('automount'):
            check_desktop()
        export = Export(cfg, target, fd, lambda: stopping or parent.poll(0), adb if monitored else None)
        if not export.stopped():
            try:
                export.serve()
            finally:
                # End the data channel before checking the host ADB connection.
                if not export.fastboot:
                    if not export.writing_adb:
                        with suppress(OSError):
                            os.write(2, b'ADB-IDLE\n')
                    with suppress(OSError):
                        os.close(1)
                # Unplugging also ends the session, but leaves no endpoint to drain.
                with suppress(OSError):
                    export.drain_adb()
    finally:
        try:
            if claimed:
                with suppress(OSError):  # Close still drops an unplugged device's claim.
                    ioctl(fd, RELEASE_INTERFACE, ct.c_uint(target.interface))
            os.close(fd)
            # A short or timed-out local OUT can leave adbd expecting payload.
            # Even the next host CNXN could then complete an old command.
            if export and export.writing_adb:
                raise ExportError('adb restore not confirmed: interrupted')
            if detached:
                adb.restore(target)
        finally:
            if tracker is not None:
                tracker.close()


if __name__ == '__main__':
    try:
        main()
    except (Exception, KeyboardInterrupt) as exc:
        message = str(exc) if isinstance(exc, ExportError) else 'USB export failed'
        if isinstance(exc, OSError):
            message = 'USB system error %s' % exc.errno
        try:
            os.write(2, (message + '\n').encode())
        except OSError:
            pass
        sys.exit(1)
