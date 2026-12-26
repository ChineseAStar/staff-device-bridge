# staff-device-server

Host for [Staff Device Bridge](https://github.com/ChineseAStar/staff-device-bridge). Share selected Android devices with dedicated test environments. Node.js 24+ on Windows or Ubuntu; use Android Platform Tools from the device vendor or Android SDK.

**Use only on a trusted, isolated network. Never expose the bridge directly to the public internet.** There is no server authentication or transport encryption. Anyone on the network path can read or alter admin passwords, tokens, device commands and screen streams.

**Server 0.2.8 and Client 0.2.3 are not published yet.** Use verified local packages from the same build, not npm’s `latest`. Upgrade both ends together. Existing approvals and the admin password carry over with the original server settings and client keys. The device service still uses TCP protocol v2, but the shared connection has changed; do not pair it with an older client.

## Share devices by serial

On the phone host, verify the package against a trusted `SHA256SUMS`, install it in a dedicated environment and choose a reachable LAN IPv4 address from the list. npm needs access to runtime dependencies on first install.

```sh
npm install -g ./staff-device-server-0.2.8.tgz
staff-device-server --version
staff-device-server --list-interfaces
staff-device-server --host 192.168.1.100 --port 9528 --web-port 9527
```

1. Authorize this computer for USB debugging on the phones. Confirm the devices with `adb devices -l` on the host. Keep its ADB server private. Allow only trusted test hosts to reach port 9528 and management computers to reach 9527.
2. Keep Server running. Open the printed `Admin:` or `Remote admin:` address. Use the existing password or read `~/.staff-device/admin-password.txt` as the service account. Never share credentials.
3. In each dedicated test environment, install the verified Client package and start it **before** any local ADB daemon. The `Client:` and `Client (background):` lines in the Server log assume this CLI is installed. Replace `HOST` with the reachable device service address (`HOST:PORT` if not using 9528). Omit `--group` for independent approval, or append `--group android-test` to request membership.

    ```sh
    npm install -g --offline ./staff-device-client-0.2.3.tgz
    staff-device-client -d --server HOST
    ```

4. In the console, compare the full SHA256 fingerprint with the Client output and review the requested group and devices before approving. Background startup is not approval. Anyone with access to the client's loopback port can use the granted devices, including shell, file and reboot operations.
5. In the test environment, use the real serial from `adb devices -l` with the stock CLI. Use `devices[].id` from `status --json` for waits across a disconnect.

    ```sh
    staff-device-client status --json
    adb devices -l
    adb -s SERIAL shell echo ok
    staff-device-client wait-ready --device DEVICE_ID --timeout 180
    ```

Client serves the approved devices on `127.0.0.1:5037` by default. Leave that port free and do not publish it. If occupied, startup fails without stopping the existing service. Choose a free client port with `--adb-port PORT` on launch and all local Client commands, and use `adb -P PORT` in that environment. This is independent of the host's `--adb-port`.

Start Client once, not in every terminal. Existing and new shells (including separate Docker exec sessions) use the same approved devices if they share the loopback network and use the default ADB endpoint. No shell environment changes are needed. Keep Client running independently of terminal lifetimes and start it again after a container restart. Use separate networks and identities for users who must not share access.

Shared mode replaces the previous per-device ADB connections. No receiver or USB mount is needed. USB metadata describes the phone host, not a local device node. Client supports listing, tracking and selected device services such as shell and file sync, not unrestricted access to the host ADB server. Shared Fastboot still uses separate TCP registrations.

`adb forward` binds **only to the client's `127.0.0.1`**, not the phone host. For example, `adb -s SERIAL forward tcp:0 tcp:8080` prints the client port allocated for the phone's TCP port 8080. **`adb reverse` is not supported in shared mode.**

- The listener must be `tcp:0` or `tcp:PORT`. Device targets are limited to `tcp:PORT`, `localabstract:NAME` (1–107 ASCII letters, digits or `._-`) and `jdwp:PID`. Use 1–65535 for `PORT` and 1–2147483647 for `PID`, without leading zeros.
- Use `adb forward --list` to inspect mappings. Rebinding and removal are scoped to the selected device (`--no-rebind`, `--remove tcp:PORT`, `--remove-all`). Each Client supports up to 128 forwards with 64 concurrent connections each. Device loss, revocation or a Server disconnect closes the affected listeners and connections. Recreate forwards after reconnecting.

**Shared ADB is a protocol subset.** Client handles common host requests locally and filters advertised features. Server selects the authorized transport and forwards allowed device requests unchanged. Vendor programs invoked inside `adb shell` depend on phone permissions. Separate vendor services (such as `vendor:status`) require exact per-client, per-device approval; custom host commands are not forwarded. `adb tcpip`, `adb usb`, `adb connect`, pairing and reverse are not supported through shared access. Switching adbd listeners affects the whole phone; it is not the same as forwarding an application port.

## Exclusive Linux USB/IP preview

Use `staff-device-server --usbip --host HOST` on native Linux with a local IPv4 address, Python 3.9+, USB device permissions and an authorized phone. Check `adb server-status` for LIBUSB and single-device attach/detach support. The option does not switch an already running ADB server. On supported Linux amd64 Docker hosts (systemd, cgroup v2, recognized device policies), install the matching `staff-device-usb` service once with a fixed upstream. In an existing eligible container with stock adb and a free local ADB port, run `staff-device-client -d --usb-host --server HOST:9528` using that exact endpoint. No per-container USB mounts or Docker API access are required. The console can generate this command when Server USB/IP is enabled; it does not validate the Docker host. A separate legacy path uses a dedicated mounted slot and Client `--usbip`. Do not mix them. Follow the [USB instructions in the matching source tree](../../README.md#linux-usb-独占预览) for receiver setup and return checks. Never expose raw USB/IP or ADB ports. Use only mutually trusted, isolated hosts; USB traffic reaches the receiver kernel.

**Mixed access (limited preview).** With the same Linux host service, use `staff-device-client -d --mixed --server HOST:9528` instead. Approve this distinct identity (no group) and choose shared or exclusive USB for each phone. The combined gateway lists both, but is not a complete stock ADB server. USB device services use the container's own stock daemon. Use pure `--usb-host` for tools that require native host requests. The mixed control and all data channels use the configured receiver even when no USB phone is assigned. Each change of mode closes that phone's old channels. While any mixed approval exists, even empty, `access.json` uses version 2. Back up before upgrading. Older builds cannot read this file. Explicitly revoking the last mixed approval restores format 1.

The console's Commands page includes local administrator instructions for the independent host package, not remote execution. USB imports are visible to the receiving host. Its ADB daemon can claim the interface before a container does, and Fastboot can enumerate it. Different ADB ports do not prevent this. On the verified baseline `./staff-device-usb tool-isolation` prints current systemd settings for administrator review only, for managed tools on dedicated VHCI buses. It cannot affect existing daemons. Use shared mode or a dedicated receiver if host tools cannot be isolated. The installer has a single uninstall path. It leaves kernel modules loaded; removing unused modules is a separate, optional administrator decision, not an automatic cleanup step.

Approve the separate USB identity explicitly. No groups or remote addresses. The client gets the full ADB interface, including reboot requests, not shared-mode service filtering. Fastboot requires a separate grant and only allows getvar and reboot commands. Register different mode serials in advance. While exclusive, web control and shared access are suspended; clearing the devices preserves approval. New container ADB keys require on-phone authorization.

To return one device, remove its assignment. To return all devices, stop the USB client first. For each Android phone, check `adb devices -l` and `adb -s SERIAL shell echo ok` on the phone host before stopping the corresponding receiver. The exporter checks twice for a detached, idle interface. It only retries an acknowledged `attach` once, never a failed or timed-out command. An acknowledgement alone is insufficient. A detached host row is expected during an active export, but a leftover detached row blocks a new handoff. Duplicate rows, including mode aliases, are conflicts even if one is online. A conflicting identity stops further attach attempts for that handoff, even if it later looks unique. Wait for the exporter to exit. Shared clients and web controls cannot use the returning Android USB connection until a unique host ADB transport answers a fresh Shell probe. Server then clears the return warning and applies the current grants, even if Android is still booting. Reopen shells, recreate forwards and look up new transport IDs. A separately authorized, verified Fastboot connection does not require an Android Shell. Cancel any stale USB debugging prompt after revocation or disconnection; verify the full fingerprint on a fresh request. Check the device card for a pending return, a busy interface, a detached device or an unconfirmed return. Do not force `adb reconnect` or restart global ADB.

For exclusive ADB, the exporter buffers one standard packet before writing it to the phone. Early USB completions acknowledge buffering only. Disconnects, cancellations and stalled fragments discard incomplete packets without replay. If a physical write is uncertain, the exporter skips automatic `attach`. Check that phone's USB connection before continuing.

Before exporting Android USB, Server creates an empty `usb-<device identity hash>.pending` file in its configuration directory. If Server stops mid-export or the exporter cannot confirm a safe write boundary, the file remains. Restart with the same `--home`, even in shared-only mode. Until that phone answers a fresh Shell probe on a unique local USB transport and Server removes the file, it won't share that connection, enable web controls on it or take over the unlisted interface. The file grants no access. If creation or removal fails, check the configuration directory and write permissions. Don't delete markers manually or run multiple Servers against the same directory.

If a mounted device stays `offline` with no USB/IP traffic for at least 25 seconds, or `waiting` for Shell with no traffic for at least 15 seconds, only that stream is closed for remount. This also covers a lost first handshake. The timer does not apply to `unauthorized` (the phone is waiting for approval), healthy idle devices, or Fastboot.

Shared clients can continue on other phones. To disable USB globally after all returns, restart this Server without `--usbip` during maintenance. Keep the approvals and volumes. Before downgrading, verify a compatible backup; older servers may not understand USB grants or cleared independent assignments.

## WSL2 (Server 0.2.5+)

Launch from WSL as usual. Windows ADB requires WSL interop, Windows Node.js 24+ (`node.exe` on the WSL PATH) and Windows access to the package and private WSL settings directory (`0700`). The launcher checks both local ADB servers without starting either for detection. When both tools are installed it prefers WSL unless only Windows has online devices. Only one source is active. In Settings, check the paths, versions and counts, refresh detection, or pin a source and restart the bridge from WSL. Alternatively pass `--adb-path /mnt/c/platform-tools/adb.exe` or an absolute Linux adb path for this run.

The Windows source runs the same installation under Windows Node, retaining the WSL `--home`. ADB operations, mirroring and listeners then use the Windows network. Check `--list-interfaces` and firewall rules on the active system; avoid pinning a Fastboot path from the other OS. Do not forward or expose port 5037.

## Common commands

The 常用命令 page provides copyable launch, status, logs, wait, stop, ADB and PM2 commands. It does not run them. The Clients, Groups and 常用命令 pages default to the installed Client CLI and background startup (`-d`). For offline use without installation, select the verified Client tarball from the same build in the working directory. Uncheck background mode for foreground use. Only use the PM2 examples for an existing process named `staff-device`.

Run `staff-device-server --help` for all options. Flags override environment variables, saved settings and defaults. `--home`, `--adb-port`, `--adb-path`, `--fastboot-path` and `--scrcpy-server-path` override the configuration directory, host ADB server port and tool paths for this run. `--list-interfaces` exits without starting services.

## Web administration

- `--host`, `DEVICE_HOST` or the saved device address also controls remote administration. There is no separate switch. Use `--host 127.0.0.1` for local-only service. `0.0.0.0` selects all IPv4 interfaces, not a destination. Restart after interface changes.
- Both the admin console (default port 9527, `--web-port`) and mobile access (default port 9529) use HTTP and WebSocket (WS). There is no HTTPS configuration. Open `http://127.0.0.1:9527` locally or, for example, `http://192.168.1.100:9527` remotely. **Remote HTTPS sessions do not carry over to HTTP. Sign in once on HTTP with your existing password after upgrading.**
- If no admin password exists, startup generates an 8-character random password. The log shows only the path to `admin-password.txt` under `--home`. Use a private directory accessible only to the service account. From either console, change the password in Settings using the current password and an 8–128 character replacement. This removes the initial password file and revokes other admin sessions. Editing that file does not change the password.
- Sign in separately per browser origin. Sessions last up to 8 hours in one tab. On private computers, Remember me lasts 90 days and renews up to once daily when the dashboard is visible, including after restarts. Sign out to revoke the current session.
- Protect `admin.json` (salted scrypt password hash and session digests). For password recovery stop the service, securely move aside that file and any initial password file, then restart to generate a new password. Do not restore old sessions.

## Phone controls

- The Web console and checksum-verified scrcpy-server 3.3.3 are included; no desktop scrcpy or Java installation is needed. Mirroring runs a temporary program on the phone. Local browsers prefer WebCodecs. Remote browsers without WebCodecs fall back to software decoding for H.264 Baseline.
- Starting control wakes the phone automatically. Drag up on the screen with a mouse or finger to swipe. Read-only mirroring never wakes the device.
- Enable charging stay-awake on a single phone or a selected batch. This changes the Android power setting, independently of network keep-alive. It survives disconnection and service restarts. Use Restore while online before removing the device or retiring the server; the original value is saved per physical phone in `profiles.json`.
- Set a separate inactivity timeout (15–86400 seconds, including custom values) on one phone or a batch. The server writes and verifies `system screen_off_timeout` for the current Android user. This does not wake the phone or guarantee indefinite operation; device policies may shorten the interval. Restore the first saved timeout separately before switching Android users or retiring the server. Unexpected external changes block restoration.
- The admin-only ADB terminal runs one non-interactive Android shell v2 command per request on the selected device, not on the host. Limits: 30 seconds and 256 KiB of output. Cancel closes the channel but may not stop a process on Android. As of Server 0.2.6, web commands, screen actions and interactive control (including mobile) leave client streams connected. Manual input may still affect automation.

## Shared approvals and permissions

For each connection the server sends a fresh random challenge. The client signs the challenge and request together with its existing Ed25519 private key. Keys are scoped to the server hostname or IP and port, client ADB port and group (including no group). Keep those values unchanged to reuse an approved shared identity. Each new identity needs approval.

- No `--group` means independent access. There is no default group. `--name` is only a display label. Knowing a group name never grants access. Removing the last device from an independent client clears its assignments but keeps approval. Revoke the identity explicitly to require fresh approval.
- The Groups page can create groups before any client connects, generate launch commands and manage offline or online members. New identities still require approval.
- For a new group, select devices and optional USB Fastboot permissions, then approve and create the group in one step. For an existing group, review its members and inherited permissions, then approve and join. Changes apply to all members. Clearing devices keeps membership. Revoke one member without affecting others, or delete the group to revoke everyone in it. Vendor extensions are per client and device, never inherited or persisted.
- The server saves approved fingerprints, groups and independent grants in `access.json` under `--home` (default `~/.staff-device`). Protect and back up this directory together with device profiles and remote registrations. Retain a separate private writable `STAFF_DEVICE_HOME` volume for each client. Do not share keys or bake them into images. Without its original client key, a container needs fresh approval. `stop` ends the session without revoking persistent access. Revoke even offline clients in the console.
- Access is shared by default. Confirm temporary exclusive access for an authorized online client to disconnect other clients' streams for that phone without revoking their grants. Release it in the console to resume sharing. Exclusivity also ends on graceful shutdown, loss of access, lease expiry (about two minutes after disconnection) or a server restart. Manual pauses block **all** clients across USB and remote ADB connections to the same phone. Interrupted commands are not replayed.

## Devices and tools

Explicitly registered remote ADB addresses and confirmed hardware serials survive restarts. A different phone at the same address is blocked until the operator revokes the grants, verifies and re-registers it.

Remote ADB keep-alive is opt-in per registered endpoint, with bulk editing in the local console. For a 10-minute idle cutoff, enable it with the default 180-second interval (range 30–86400 seconds). The host sends a separate lightweight request when idle, without writing to interactive shells. The policy persists; no browser or Client is needed. Automatic reconnect is separate and enabled by default. An assigned phone still gets regular readiness checks even with keep-alive disabled. This does not renew fixed leases or restore interrupted commands.

Mobile access is off by default. Enable it in local Settings and allow only trusted devices to reach its port. Choose one phone and generate a single-use QR invitation (2 minutes, view-only unless explicitly granted control). Keep the code private. Generating a new code invalidates the previous unused code. Pairing grants no admin access. Sessions last up to 8 hours in the current tab. Revoke a session in Settings or close mobile access to revoke all sessions.

In shared mode, Fastboot requires explicit permission per USB device, individually or via a group. Check `fastboot devices` in the client environment and use the listed target, e.g. `fastboot -s tcp:127.0.0.1:PORT getvar product`. Disabling it clears these grants; a missing executable blocks use without erasing them. Concurrent commands on the same device may be rejected as busy. It is not full USB redirection. Only enable mode switching after verifying the device can return to Android. Vendor diagnostics require exact additional grants; Fastboot vendor commands also need compatible USB drivers and the optional `usb` dependency. No Fastboot image transfers or flashing.

Apache-2.0. See `scrcpy-LICENSE.txt` and `dist/THIRD-PARTY-NOTICES.txt` for third-party components.
