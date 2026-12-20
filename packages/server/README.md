# staff-device-server

Host for [Staff Device Bridge](https://github.com/ChineseAStar/staff-device-bridge). Share selected Android devices with dedicated test environments. Node.js 24+ on Windows or Ubuntu; use Android Platform Tools from the device vendor or Android SDK.

After checking the publisher and release, run on the computer connected to the phones:

```sh
npx -y staff-device-server@0.1.1 --list-interfaces
npx -y staff-device-server@0.1.1 --host 192.168.1.100 --port 9528 --web-port 9527
```

Replace the example with your local IPv4 address. By default both services bind to loopback. `--host 0.0.0.0` exposes the device service on all IPv4 interfaces; clients must use a real address. The Web console remains on loopback. Flags override environment variables, saved settings and defaults. `--home`, `--adb-port`, `--adb-path`, `--fastboot-path` and `--scrcpy-server-path` override the configuration directory, local ADB server port and tool paths for this run. `--list-interfaces` and `--show-pin` exit without starting any services.

Before public release, use `npx -y --package ./staff-device-server-0.1.1.tgz staff-device-server` with a verified local tarball. npm must resolve the runtime dependencies on first install. Run `--help` for environment overrides or `--version` to inspect the installed CLI.

1. Keep the server running. Open the **private** `Admin:` URL locally. Do not share the URL, startup logs or `~/.staff-device/identity.json`.
2. Allow USB debugging on the test phones. Check the tools in Settings. Fastboot is optional. The Web console and checksum-verified scrcpy-server 3.3.3 are included; no desktop scrcpy or Java installation is needed. Mirroring runs a temporary program on the phone and requires a browser with WebCodecs H.264 support.
3. By default both listeners are loopback-only. For remote clients choose the reachable LAN IPv4 address and device port in Settings, save and restart. Allow only trusted test hosts to reach TCP 9528. Do not expose the admin or ADB server ports.
4. Share only the `Client:` command. Version 0.1.1 clients trust and remember the first server certificate unless `--pin` is supplied. For untrusted first connections or ephemeral containers, provide the existing certificate fingerprint from `staff-device-server --show-pin` via a trusted channel. Compare the pending fingerprint with the one printed by `staff-device-client` before granting devices. A grant gives the entire test environment broad ADB shell access. Client restarts and server restarts require fresh approval.

Explicitly registered remote ADB addresses and confirmed hardware serials survive restarts. A different phone at the same address is blocked until the operator verifies and re-registers it. Client grants do not persist. Manual pauses and control sessions apply across USB and remote ADB connections with the same physical identity.

Remote ADB keep-alive is opt-in per registered endpoint, with bulk editing in the local console. For a 10-minute idle cutoff, enable it with the default 180-second interval (range 30–86400 seconds). The host sends a separate lightweight request when idle, without writing to interactive shells. The policy persists; no browser or Client is needed. Automatic reconnect is separate and enabled by default. An assigned phone still gets regular readiness checks even with keep-alive disabled. This does not renew fixed leases or restore interrupted commands.

Optional mobile HTTPS access is off by default. Configure `mobile.crt` and `mobile.key` in the settings directory for a trusted certificate covering the selected IP, or verify and trust the generated leaf certificate on supported devices. Do not bypass certificate warnings. Enable mobile access on a trusted LAN, choose a device and generate a one-use QR invitation (2 minutes, view-only unless explicitly granted control). Revoke paired sessions in Settings. They expire after 8 hours or when mobile access closes. Keep all private keys and invitation codes private.

Fastboot requires a separate grant for each USB device. It is not full USB redirection. Only enable mode switching after verifying the device can return to Android. Vendor diagnostics require exact additional grants; Fastboot vendor commands also need compatible USB drivers and the optional `usb` dependency. No Fastboot image transfers or flashing.

Apache-2.0. See `scrcpy-LICENSE.txt` and `dist/THIRD-PARTY-NOTICES.txt` for third-party components.
