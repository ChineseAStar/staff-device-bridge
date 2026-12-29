"""One private GNOME automount inhibitor per USB handoff. No device access."""

import os
import select
import signal
import sys
import time


MANAGER = 'org.gnome.SessionManager'
PATH = '/org/gnome/SessionManager'
AUTOMOUNT = 16


class Inhibitor:
    def __init__(self, dbus, bus):
        self.bus = bus
        # Address the original owner; don't activate a session or send its
        # cookie to a replacement SessionManager, even during cleanup.
        self.owner = bus.get_name_owner(MANAGER)
        obj = bus.get_object(self.owner, PATH, introspect=False)
        self.manager = dbus.Interface(obj, MANAGER)
        self.properties = dbus.Interface(obj, 'org.freedesktop.DBus.Properties')
        self.cookie = None
        self.uint = dbus.UInt32

    def check(self):
        if (self.bus.get_name_owner(MANAGER) != self.owner or
                not self.properties.Get(MANAGER, 'SessionIsActive', timeout=1)):
            raise RuntimeError('inactive desktop')
        if self.cookie is None:
            self.cookie = self.manager.Inhibit('StaffDeviceBridge', self.uint(0),
                                               'Android USB handoff', self.uint(AUTOMOUNT), timeout=1)
        # Another application's inhibition is never a substitute for our cookie.
        if not self.cookie or not self.manager.IsInhibited(self.uint(AUTOMOUNT), timeout=1):
            raise RuntimeError('automount not inhibited')

    def close(self):
        if self.cookie:
            self.manager.Uninhibit(self.cookie, timeout=1)


def hold(guard):
    # The exporter asks on a dedicated pipe immediately before detach/claim.
    # Only Server can release, AFTER exporter exit and host stability checks.
    while True:
        if select.select([0], [], [], 1)[0]:
            try:
                command = os.read(0, 1)
            except ConnectionResetError:
                command = b''
            if command == b'!':
                return
            if not command:
                # Parent crash: leave a bounded window for exporter cleanup.
                time.sleep(60)
                return
            if command != b'?':
                raise RuntimeError('bad guard request')
        else:
            if guard.cookie is None:
                continue
            command = None
        signal.alarm(5)
        try:
            guard.check()
        finally:
            signal.alarm(0)
        if command:
            try:
                os.write(1, b'+')
            except (BrokenPipeError, ConnectionResetError):
                # The parent may die during an in-flight D-Bus check.
                time.sleep(60)
                return


def main():
    # Process-group termination must not bypass the parent EOF grace period.
    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, signal.SIG_IGN)
    import dbus
    # Never auto-launch a session bus. Use the login user's runtime socket.
    signal.alarm(5)
    bus = dbus.bus.BusConnection(f'unix:path=/run/user/{os.getuid()}/bus')
    try:
        guard = Inhibitor(dbus, bus)
        signal.alarm(0)
        try:
            hold(guard)
        finally:
            signal.alarm(3)
            guard.close()
    finally:
        bus.close()


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit(1)  # Never include D-Bus details in a device log.
