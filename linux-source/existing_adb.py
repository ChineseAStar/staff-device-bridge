#!/usr/bin/python3 -ISB
"""Existing-only ADB client for the Linux source profile, not a general adb CLI."""

import os
from pathlib import Path
import re
import socket
import sys


PORT = 5037
SDK = Path.home() / 'Android/Sdk/platform-tools/adb'
VERSION = b'35.0.2'
BUILD = b'12147458'


def require(ok):
    if not ok:
        raise ValueError('managed ADB check failed')


def listeners():
    for name in ('tcp', 'tcp6'):
        path = Path('/proc/net') / name
        if name == 'tcp6' and not path.exists():
            continue
        with path.open('rb') as table:
            next(table)
            for line in table:
                fields = line.split()
                address, port = fields[1].split(b':')
                if fields[3] == b'0A' and int(port, 16) == PORT:
                    yield address, int(fields[7]), int(fields[9])


def identity(pid):
    # A matching protocol version (even the same binary) isn't a process pin.
    proc = Path('/proc') / str(pid)
    require(pid > 1 and proc.stat().st_uid == os.getuid() != 0)
    require((proc / 'exe').readlink() == SDK and (proc / 'exe').samefile(SDK))
    born = int((proc / 'stat').read_bytes().rsplit(b')', 1)[1].split()[19])
    [(address, uid, inode)] = listeners()
    require(address == b'0100007F' and uid == os.getuid() and inode > 0)
    for fd in (proc / 'fd').iterdir():
        try:
            if str(fd.readlink()) == f'socket:[{inode}]':
                return pid, born, inode
        except FileNotFoundError:
            continue
    raise ValueError('wrong listener')


def read(sock, size):
    data = bytearray()
    while len(data) < size:
        chunk = sock.recv(size - len(data))
        require(chunk)
        data.extend(chunk)
    return bytes(data)


def send(sock, service):
    data = service.encode('ascii')
    sock.sendall(f'{len(data):04x}'.encode() + data)
    require(read(sock, 4) == b'OKAY')


def query(pin, service, transport=None):
    with socket.create_connection(('127.0.0.1', PORT), timeout=1) as sock:
        # Check after connect, not just before launching a subprocess. Never
        # reconnect or replay a request, even when the last reply was torn.
        require(identity(pin[0]) == pin)
        if transport is not None:
            send(sock, 'host:transport-id:' + transport)
        send(sock, service)
        if service.startswith('exec:'):
            data = bytearray()
            while chunk := sock.recv(8192):
                data.extend(chunk)
                require(len(data) <= 65536)
            return bytes(data)
        size = read(sock, 4)
        require(re.fullmatch(rb'[0-9a-fA-F]{4}', size))
        return read(sock, int(size, 16))


def check_status(raw):
    # AdbServerStatus in adb_host.proto. Only accept this pinned wire profile;
    # never relay log paths or other daemon metadata to Bridge.
    fields = {}
    pos = 0

    def number():
        nonlocal pos
        total = 0
        for shift in (0, 7, 14):
            byte = raw[pos]
            pos += 1
            total |= (byte & 127) << shift
            if not byte & 128:
                require(not shift or byte)
                return total
        raise ValueError('invalid status')

    while pos < len(raw):
        field, wire = divmod(number(), 8)
        require(1 <= field <= 12 and field not in fields)
        require(wire == (2 if 5 <= field <= 10 else 0))
        n = number()
        if wire:
            require(pos + n <= len(raw))
            fields[field] = raw[pos:pos + n]
            pos += n
        else:
            fields[field] = n
    require(fields[1] == 2 and fields[2] == 1 and fields[5] == VERSION
            and fields[6] == BUILD and fields[7] == os.fsencode(SDK))


def ready(pin):
    require(query(pin, 'host:version') == b'0029')
    check_status(query(pin, 'host:server-status'))


def request(pin, args):
    if args[:2] == ['-H', '127.0.0.1']:
        args = args[2:]
    if args[:2] == ['-P', str(PORT)]:
        args = args[2:]
    else:
        require(args == ['version'])
    if args == ['version']:
        return b'Android Debug Bridge version 1.0.41\nVersion ' + VERSION + b'-' + BUILD + b'\n'
    if args in (['staff-check'], ['server-status']):
        ready(pin)
        return b'' if args == ['staff-check'] else b'usb_backend: LIBUSB\nversion: "' + VERSION + b'"\n'
    if args in (['devices', '-l'], ['staff-list']):
        return b'List of devices attached\n' + query(pin, 'host:devices-l')
    require(len(args) >= 3 and args[0] == '-t' and re.fullmatch(r'[1-9][0-9]{0,15}', args[1]))
    transport = args[1]
    require(int(transport) < 2**53)
    command = args[2:]
    if command == ['features']:
        features = query(pin, f'host-transport-id:{transport}:features')
        require(re.fullmatch(rb'[A-Za-z0-9_,.-]{0,4096}', features))
        return features.replace(b',', b'\n')
    if command in (['attach'], ['detach']):
        # Same socket and selection order as the stock CLI's force_switch.
        return query(pin, 'host:' + command[0], transport)
    require(command in (['shell', 'getprop', 'ro.serialno'], ['shell', 'echo', 'ok'],
                        ['shell', 'getprop', 'ro.build.version.release'], ['shell', 'dumpsys', 'battery']))
    return query(pin, 'exec:' + ' '.join(command[1:]), transport)


if __name__ == '__main__':
    try:
        pid, birth, inode = map(int, os.environ['STAFF_ADB_PIN'].split(':'))
        sys.stdout.buffer.write(request((pid, birth, inode), sys.argv[1:]))
    except Exception:
        sys.exit('Managed ADB unavailable or request unsupported')
