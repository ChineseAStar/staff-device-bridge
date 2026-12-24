# staff-device-server

Host for [Staff Device Bridge](https://github.com/ChineseAStar/staff-device-bridge). Share selected Android devices with dedicated test environments. Node.js 24+ on Windows or Ubuntu; use Android Platform Tools from the device vendor or Android SDK.

**Use only on a trusted, isolated network. Never expose the bridge directly to the public internet.** There is no server authentication or transport encryption. Anyone on the network path can read or alter admin passwords, tokens, device commands and screen streams.

**Protocol v2 requires Server 0.2.3+ and Client 0.2.1+.** Device protocol v2 uses TCP (default port 9528) and is incompatible with v1. TLS, certificates, `--pin` and `--show-pin` are no longer supported. Neither side automatically reads, migrates or deletes old certificate or `.pin` files. Existing permissions and the admin password remain valid.

For **shared mode**, check the publisher and release, then run on the computer connected to the phones:

```sh
npx -y staff-device-server@latest --list-interfaces
npx -y staff-device-server@latest --host 192.168.1.100 --port 9528 --web-port 9527
```

Replace the example with your local IPv4 address. The device and admin services listen on the same address (loopback by default). Flags override environment variables, saved settings and defaults. `--home`, `--adb-port`, `--adb-path`, `--fastboot-path` and `--scrcpy-server-path` override the configuration directory, local ADB server port and tool paths for this run. `--list-interfaces` exits without starting any services.

Before public release, use `npx -y --package ./staff-device-server-0.2.8.tgz staff-device-server` with a verified local tarball. npm must resolve the runtime dependencies on first install. Run `--help` for environment overrides or `--version` to inspect the installed CLI.

1. Keep the server running. Use the `Admin:` or `Remote admin:` address and your existing password or the generated password in `~/.staff-device/admin-password.txt`. Never share credentials.
2. Allow USB debugging on the test phones. Check the tools in Settings. Fastboot is optional. The Web console and checksum-verified scrcpy-server 3.3.3 are included; no desktop scrcpy or Java installation is needed. Mirroring runs a temporary program on the phone. Local browsers prefer WebCodecs. Remote browsers without WebCodecs fall back to software decoding for H.264 Baseline.
3. For remote access choose the reachable LAN IPv4 address and device port in Settings, save and restart. Restrict the device port to trusted test hosts and the admin port to trusted management computers. Do not expose the ADB server port.
4. Share only the `Client:` command. Before granting devices, compare the pending client fingerprint with the SHA256 fingerprint printed by `staff-device-client`. A grant gives the entire test environment broad ADB shell access.

## Shared ADB by serial (preview)

Use matching verified local packages from the same build. On the phone host, start the ordinary Server. In a dedicated container, before any local adb daemon starts, run `staff-device-client -d --adb-server --server HOST` (optional `--group NAME`). No USB mount or host receiver is required. This reuses the existing shared identity and approvals. A busy loopback port fails startup without stopping the other service. Do not publish this port. The network trust requirements still apply.

Use `adb devices -l` and `adb -s SERIAL shell echo ok` after approval. Use `devices[].id` from `status --json` for `wait-ready`. The USB metadata describes the phone host, not local USB nodes. Device lists, tracking and selected device services are supported; this is not a transparent daemon proxy. Server management commands and forward/reverse are unavailable. To revert, run `staff-device-client stop` and restart without `--adb-server`.

## Exclusive Linux USB preview (0.2.8, Client 0.2.3+)

Verify the local Server and Client packages against a trusted `SHA256SUMS`; do not rely on `@latest`. Opt in with `staff-device-server --usbip --host HOST` on native Linux with Python 3.9+, USB device permissions and an authorized phone. Check `adb server-status` for LIBUSB and single-device attach/detach support. The option does not switch an already running ADB server. Follow the [receiver and Docker setup](https://github.com/ChineseAStar/staff-device-bridge/blob/codex-cloud/README.md) using verified builds. Never expose raw USB/IP or ADB ports. Use only trusted, isolated hosts and networks; USB traffic reaches the receiver kernel.

Approve the separate USB identity explicitly. No groups or remote addresses. The client gets the full ADB interface, including reboot requests, not shared-mode service filtering. Fastboot requires a separate grant and only allows getvar and reboot commands. Register different mode serials in advance. While exclusive, web control and shared access are suspended; clearing the devices preserves approval. New container ADB keys require on-phone authorization.

To return one device, remove its assignment. To return all devices, stop the USB client first. For each Android phone, check `adb devices -l` and `adb -s SERIAL shell echo ok` on the phone host before stopping the corresponding receiver. An `attach` acknowledgement alone is insufficient. Check the device card for a pending return, a busy interface, a detached device or an unconfirmed return. Do not force `adb reconnect` or restart global ADB.

Shared clients can continue on other phones. To disable USB globally after all returns, restart this Server without `--usbip` during maintenance. Keep the approvals and volumes; do not open the new USB grant files with an older server without verifying compatibility. See the matching source README for deployment, acceptance and rollback.

## WSL2 (Server 0.2.5+)

Launch from WSL as usual. Windows ADB requires WSL interop, Windows Node.js 24+ (`node.exe` on the WSL PATH) and Windows access to the package and private WSL settings directory (`0700`). The launcher checks both local ADB servers without starting either for detection. When both tools are installed it prefers WSL unless only Windows has online devices. Only one source is active. In Settings, check the paths, versions and counts, refresh detection, or pin a source and restart the bridge from WSL. Alternatively pass `--adb-path /mnt/c/platform-tools/adb.exe` or an absolute Linux adb path for this run.

The Windows source runs the same installation under Windows Node, retaining the WSL `--home`. ADB operations, mirroring and listeners then use the Windows network. Check `--list-interfaces` and firewall rules on the active system; avoid pinning a Fastboot path from the other OS. Do not forward or expose port 5037.

## Common commands

Open 常用命令 in the admin console to copy Docker launch, status, logs, wait, stop, ADB and PM2 commands. Generated npm commands use `@latest`. The web launcher defaults to background mode (`-d`, Client 0.2.2+); uncheck it for foreground use. `logs` shows recent background output. Local tarball mode uses the filename of the matching build. The page does not execute the commands.

## Web administration

- `--host`, `DEVICE_HOST` or the saved device address also controls remote administration. There is no separate switch. Use `--host 127.0.0.1` for local-only service. `0.0.0.0` selects all IPv4 interfaces, not a destination. Restart after interface changes.
- Both the admin console (default port 9527, `--web-port`) and mobile access (default port 9529) use HTTP and WebSocket (WS). There is no HTTPS configuration. Open `http://127.0.0.1:9527` locally or, for example, `http://192.168.1.100:9527` remotely. **Remote HTTPS sessions do not carry over to HTTP. Sign in once on HTTP with your existing password after upgrading.**
- If no admin password exists, startup generates an 8-character random password. The log shows only the path to `admin-password.txt` under `--home`. Use a private directory accessible only to the service account. From either console, change the password in Settings using the current password and an 8–128 character replacement. This removes the initial password file and revokes other admin sessions. Editing that file does not change the password.
- Sign in separately per browser origin. Sessions last up to 8 hours in one tab. On private computers, Remember me lasts 90 days and renews up to once daily when the dashboard is visible, including after restarts. Sign out to revoke the current session.
- Protect `admin.json` (salted scrypt password hash and session digests). For password recovery stop the service, securely move aside that file and any initial password file, then restart to generate a new password. Do not restore old sessions.

## Phone controls

- Starting control wakes the phone automatically. Drag up on the screen with a mouse or finger to swipe. Read-only mirroring never wakes the device.
- Enable charging stay-awake on a single phone or a selected batch. This changes the Android power setting, independently of network keep-alive. It survives disconnection and service restarts. Use Restore while online before removing the device or retiring the server; the original value is saved per physical phone in `profiles.json`.
- Set a separate inactivity timeout (15–86400 seconds, including custom values) on one phone or a batch. The server writes and verifies `system screen_off_timeout` for the current Android user. This does not wake the phone or guarantee indefinite operation; device policies may shorten the interval. Restore the first saved timeout separately before switching Android users or retiring the server. Unexpected external changes block restoration.
- The admin-only ADB terminal runs one non-interactive Android shell v2 command per request on the selected device, not on the host. Limits: 30 seconds and 256 KiB of output. Cancel closes the channel but may not stop a process on Android. As of Server 0.2.6, web commands, screen actions and interactive control (including mobile) leave client streams connected. Manual input may still affect automation.

## Shared mode: approvals and sharing

For each connection the server sends a fresh random challenge. The client signs the challenge and the connection request together with its existing Ed25519 private key. Keys are scoped to the server hostname or IP and port, local ADB port and group (including no group). Each new identity requires one approval. For example:

```sh
npx -y staff-device-client@latest --server 192.168.1.100:9528 --group android-test
```

- No `--group` means independent access. There is no default group. `--name` is only a display label. Knowing a group name never grants access.
- The Groups page can create groups before any client connects, generate launch commands and manage offline or online members. New identities still require approval.
- For a new group, select devices and optional USB Fastboot permissions, then approve and create the group in one step. For an existing group, review its members and inherited permissions, then approve and join. Changes apply to all members. Clearing devices keeps membership. Revoke one member without affecting others, or delete the group to revoke everyone in it. Vendor extensions are per client and device, never inherited or persisted.
- The server saves approved fingerprints, groups and independent grants in `access.json` under `--home` (default `~/.staff-device`). Protect and back up this directory together with device profiles and remote registrations. Retain a separate private writable `STAFF_DEVICE_HOME` volume for each client. Do not share keys or bake them into images. Without its original client key, a container needs fresh approval. `stop` ends the session without revoking persistent access. Revoke even offline clients in the console.
- Access is shared by default. Confirm temporary exclusive access for an authorized online client to disconnect other clients' streams for that phone without revoking their grants. Release it in the console to resume sharing. Exclusivity also ends on graceful shutdown, loss of access, lease expiry (about two minutes after disconnection) or a server restart. Manual pauses block **all** clients across USB and remote ADB connections to the same phone. Interrupted commands are not replayed.

## Devices and tools

Explicitly registered remote ADB addresses and confirmed hardware serials survive restarts. A different phone at the same address is blocked until the operator revokes the grants, verifies and re-registers it.

Remote ADB keep-alive is opt-in per registered endpoint, with bulk editing in the local console. For a 10-minute idle cutoff, enable it with the default 180-second interval (range 30–86400 seconds). The host sends a separate lightweight request when idle, without writing to interactive shells. The policy persists; no browser or Client is needed. Automatic reconnect is separate and enabled by default. An assigned phone still gets regular readiness checks even with keep-alive disabled. This does not renew fixed leases or restore interrupted commands.

Mobile access is off by default. Enable it in local Settings and allow only trusted devices to reach its port. Choose one phone and generate a single-use QR invitation (2 minutes, view-only unless explicitly granted control). Keep the code private. Generating a new code invalidates the previous unused code. Pairing grants no admin access. Sessions last up to 8 hours in the current tab. Revoke a session in Settings or close mobile access to revoke all sessions.

In shared mode, Fastboot requires explicit permission per USB device, individually or via a group. Disabling it clears these grants; a missing executable blocks use without erasing them. Concurrent commands on the same device may be rejected as busy. It is not full USB redirection. Only enable mode switching after verifying the device can return to Android. Vendor diagnostics require exact additional grants; Fastboot vendor commands also need compatible USB drivers and the optional `usb` dependency. No Fastboot image transfers or flashing.

Apache-2.0. See `scrcpy-LICENSE.txt` and `dist/THIRD-PARTY-NOTICES.txt` for third-party components.
