# staff-device-server

Host for [Staff Device Bridge](https://github.com/ChineseAStar/staff-device-bridge). Share selected Android devices with dedicated test environments. Node.js 24+ on Windows or Ubuntu; use Android Platform Tools from the device vendor or Android SDK.

After checking the publisher and release, run on the computer connected to the phones:

```sh
npx -y staff-device-server@0.2.1 --list-interfaces
npx -y staff-device-server@0.2.1 --host 192.168.1.100 --port 9528 --web-port 9527
```

Replace the example with your local IPv4 address. By default both services bind to loopback. `--host 0.0.0.0` exposes the device service on all IPv4 interfaces; clients must use a real address. The console remains local unless you explicitly enable remote administration. Flags override environment variables, saved settings and defaults. `--home`, `--adb-port`, `--adb-path`, `--fastboot-path` and `--scrcpy-server-path` override the configuration directory, local ADB server port and tool paths for this run. `--list-interfaces` and `--show-pin` exit without starting any services.

Before public release, use `npx -y --package ./staff-device-server-0.2.1.tgz staff-device-server` with a verified local tarball. npm must resolve the runtime dependencies on first install. Run `--help` for environment overrides or `--version` to inspect the installed CLI.

1. Keep the server running. Open the **private** `Admin:` URL locally. Do not share the URL, startup logs or `~/.staff-device/identity.json`.
2. Allow USB debugging on the test phones. Check the tools in Settings. Fastboot is optional. The Web console and checksum-verified scrcpy-server 3.3.3 are included; no desktop scrcpy or Java installation is needed. Mirroring runs a temporary program on the phone and requires a browser with WebCodecs H.264 support.
3. By default both listeners are loopback-only. For remote clients choose the reachable LAN IPv4 address and device port in Settings, save and restart. Allow only trusted test hosts to reach TCP 9528. Do not expose the ADB server port.
4. Share only the `Client:` command. Since 0.1.1, clients trust and remember the first server certificate unless `--pin` is supplied. For untrusted first connections or ephemeral containers, provide the existing certificate fingerprint from `staff-device-server --show-pin` via a trusted channel. Compare the pending fingerprint with the one printed by `staff-device-client` before granting devices. A grant gives the entire test environment broad ADB shell access.

## Remote HTTPS administration (optional, Server 0.2.1+)

- `--host` selects the address for both device access and optional remote management. Upgrades do not enable remote administration. Keep the separate `--web-port` (default 9527) restricted to trusted admin computers. Do not expose it directly to the internet.
- Open the full private `Admin:` link locally. In Settings → Network and mobile access, set a unique 12–128 character password and enable remote management. The bootstrap secret stops working. Local access stays at `http://127.0.0.1:9527`; use the displayed HTTPS URL, e.g. `https://192.168.1.100:9527`, on the admin computer. Never use `0.0.0.0` as a destination. With that bind option, the server listens separately on IPv4 addresses available at startup or enable time, excluding the local console address. Restart after interface changes.
- Verify the SHA256 fingerprint locally and trust the generated public certificate on supported browsers **before** signing in. Alternatively supply an internal CA certificate chain `admin.crt` (PEM, IP SAN) and matching `admin.key` under `--home` before startup. Only covered IPs are enabled with a custom certificate. Never bypass warnings or distribute private keys or `admin-IP.json`.
- Sign in per browser origin. Sessions last up to 8 hours in one tab or 7 days with Remember me, including across restarts. Sign out to revoke a session. Use the local console to change the password (revokes other admin sessions) or disable remote administration (disconnects remote admin sessions and their mirrors, not the device service).
- Protect `admin.json`, which stores the switch, salted scrypt password hash and session digests. For password recovery stop the server, move this file to a secure location, restart locally and use the new private bootstrap link. Do not restore old sessions.

## Approvals and sharing

**Upgrade Server first.** A 0.1.1 client still gets temporary access only. A 0.2.0 client requires a server that understands persistent identities, even without a group. Each new identity requires one approval. For example:

```sh
npx -y staff-device-client@0.2.0 --server 192.168.1.100:9528 --group android-test
```

- No `--group` means independent access. There is no default group. `--name` is only a display label. Knowing a group name never grants access.
- For a new group, select devices and optional USB Fastboot permissions, then approve and create the group in one step. For an existing group, review its members and inherited permissions, then approve and join. Changes apply to all members. Clearing devices keeps membership. Revoke one member without affecting others, or delete the group to revoke everyone in it. Vendor extensions are per client and device, never inherited or persisted.
- The server saves approved fingerprints, groups and independent grants in `access.json` under `--home` (default `~/.staff-device`). Protect and back up this directory together with the server identity, device profiles and remote registrations. Retain a separate private writable `STAFF_DEVICE_HOME` volume for each client. Do not share keys or bake them into images. Without its original client key, a container needs fresh approval. `stop` ends the session without revoking persistent access. Revoke even offline clients in the console.
- Access is shared by default. Confirm temporary exclusive access for an authorized online client to disconnect other clients' streams for that phone without revoking their grants. Release it in the console to resume sharing. Exclusivity also ends on graceful shutdown, loss of access, lease expiry (about two minutes after disconnection) or a server restart. Manual pauses and interactive control block **all** clients across USB and remote ADB connections to the same phone. Interrupted commands are not replayed.

## Devices and tools

Explicitly registered remote ADB addresses and confirmed hardware serials survive restarts. A different phone at the same address is blocked until the operator revokes the grants, verifies and re-registers it.

Remote ADB keep-alive is opt-in per registered endpoint, with bulk editing in the local console. For a 10-minute idle cutoff, enable it with the default 180-second interval (range 30–86400 seconds). The host sends a separate lightweight request when idle, without writing to interactive shells. The policy persists; no browser or Client is needed. Automatic reconnect is separate and enabled by default. An assigned phone still gets regular readiness checks even with keep-alive disabled. This does not renew fixed leases or restore interrupted commands.

Optional mobile HTTPS access is off by default. Configure `mobile.crt` and `mobile.key` in the settings directory for a trusted certificate covering the selected IP, or verify and trust the generated leaf certificate on supported devices. Do not bypass certificate warnings. Enable mobile access on a trusted LAN, choose a device and generate a one-use QR invitation (2 minutes, view-only unless explicitly granted control). Revoke paired sessions in Settings. They expire after 8 hours or when mobile access closes. Keep all private keys and invitation codes private.

Fastboot requires explicit permission per USB device, individually or via a group. Disabling it clears these grants; a missing executable blocks use without erasing them. Concurrent commands on the same device may be rejected as busy. It is not full USB redirection. Only enable mode switching after verifying the device can return to Android. Vendor diagnostics require exact additional grants; Fastboot vendor commands also need compatible USB drivers and the optional `usb` dependency. No Fastboot image transfers or flashing.

Apache-2.0. See `scrcpy-LICENSE.txt` and `dist/THIRD-PARTY-NOTICES.txt` for third-party components.
