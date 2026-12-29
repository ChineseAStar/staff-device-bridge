# staff-device-server

Host for [Staff Device Bridge](https://github.com/ChineseAStar/staff-device-bridge). Share selected Android devices with dedicated test environments. Node.js 24+ on Windows or Ubuntu; use Android Platform Tools from the device vendor or Android SDK.

**Use only on a trusted, isolated network. Never expose the bridge directly to the public internet.** There is no server authentication or transport encryption. Anyone on the network path can read or alter admin passwords, tokens, device commands and screen streams.

**Upgrade Server and Client together to 0.3.0.** Shared ADB no longer uses the control channel from Client 0.2.2. That client cannot connect to Server 0.3.0, and Client 0.3.0 rejects Server 0.2.6 because its TCP v2 challenge lacks `adb:control:2`. Stop the old clients, upgrade Server, then start matching clients. Preserve the original settings and each environment’s own identity. Use exact versions, not `latest`.

## Share devices by serial

Install the exact Server version in a dedicated environment on the phone host. Choose a reachable IPv4 address on a trusted, isolated network. For offline distribution, verify the package against a trusted checksum and provision its runtime dependencies separately.

```sh
npm install -g staff-device-server@0.3.0
staff-device-server --version
staff-device-server --list-interfaces
staff-device-server --host 192.168.1.100 --port 9528 --web-port 9527
```

1. Authorize this computer for USB debugging on the phones. Confirm the devices with `adb devices -l` on the host. Keep its ADB server private. Allow only trusted test hosts to reach port 9528 and management computers to reach 9527.
2. Keep Server running. Open the printed `Admin:` or `Remote admin:` address. Use the existing password or read `~/.staff-device/admin-password.txt` as the service account. Never share credentials.
3. In each dedicated test environment, install the verified Client package and start it **before** any local ADB daemon. The `Client:` and `Client (background):` lines in the Server log assume this CLI is installed. Replace `HOST` with the reachable device service address (`HOST:PORT` if not using 9528). Omit `--group` for independent approval, or append `--group android-test` to request membership.

    ```sh
    npm install -g staff-device-client@0.3.0
    staff-device-client -d --server HOST
    ```

4. In the console, compare the full SHA256 fingerprint with the Client output and review the requested group and devices before approving. Background startup is not approval. Anyone with access to the client's loopback port can use the granted devices, including shell, file and reboot operations.
5. **If this Client is assigned only phone A and A is online, `adb` needs no `-s` by default.** Phones assigned only to other clients neither appear nor affect selection. In the test environment, run:

    ```sh
    staff-device-client status --json
    adb devices -l
    adb shell echo ok
    staff-device-client wait-ready --timeout 180
    ```

Client serves the approved devices on `127.0.0.1:5037` by default. Leave that port free and do not publish it. If occupied, startup fails without stopping the existing service. Choose a free client port with `--adb-port PORT` on launch and all local Client commands, and use `adb -P PORT` in that environment. This is independent of the host's `--adb-port`.

Start Client once, not in every terminal. Existing and new shells (including separate Docker exec sessions) use the same approved devices if they share the loopback network and use the default ADB endpoint. No shell environment changes are needed. Keep Client running independently of terminal lifetimes and start it again after a container restart. Use separate networks and identities for users who must not share access.

### Ordinary shared selection

With **both A and B assigned** and A online, check the synchronized list. A `device` or `offline` row for B makes default selection ambiguous. Use `adb -s SERIAL shell echo ok` with A's real serial. If B is absent from host ADB, only A appears and is selected by default. `status --json` still lists both assignments, so `wait-ready` needs `--device DEVICE_ID` from `devices[].id`.

An `offline` row requires a confirmed USB identity, a unique matching host transport and a valid matching `usb:` path (e.g. `usb:1-2.3`). Both host `offline` rows and `device` rows still under inspection can appear this way in Client ADB. Exclusive access hides the row from other clients, not from the temporary exclusive owner. Remote ADB, unauthorized, detached, conflicting, paused or returning devices get no offline rows. A Linux replug pair (see [Handback and recovery](#handback-and-recovery)) is never published as offline. Only the verified online row can be shared.

Selecting an offline row alone fails with `device offline`. It has no active route, features or forwards. `status --json` keeps the serial and distinguishes `offline` from `checking`; `online`, `adbOnline` and `ready` are all `false`. An absent phone has an empty `adb` field. `usb:` describes the phone host; `transport_id` is local to Client. No receiver or USB mount is needed.

Without an exact serial or local transport ID, Server rechecks new selections, direct `get-*` / `features` queries and `forward` changes against the latest list published for that Client. This includes default, USB, remote ADB and supported qualifier selections. The sole match must be a live connection from the original candidates. Established streams and forwards stay pinned. This recheck and offline rows apply only to ordinary sharing, not mixed or pure USB access.

### Shared ADB limits

- Lists, tracking, waits and direct `get-*` / `features` queries by exact serial or local transport ID use Client's local snapshot. `host:track-devices` (also `-l`, `-proto-binary`, `-proto-text`) sends the first snapshot and changes only. Up to 32 trackers per Client.
- `wait-for-<any|usb|local>-…` accepts `device`, `any`, `disconnect` or combinations. Multiple matches fail first. `device` and `any` require an online transport, not Android readiness; `disconnect` also succeeds for an offline or absent target. Up to 64 pending waits, at most 56 for arrival.
- `host:host-features` advertises only `devicetracker_proto_format,server_status`. `host:server-status` describes the local gateway. `features` reports a filtered subset for the selected online shared device.

`adb forward` binds **only to the client's `127.0.0.1`**, not the phone host. For example, `adb -s SERIAL forward tcp:0 tcp:8080` prints the client port allocated for the phone's TCP port 8080. **`adb reverse` is not supported on shared phones, including in mixed mode.**

- The listener must be `tcp:0` or `tcp:PORT`. Device targets are limited to `tcp:PORT`, `localabstract:NAME` (1–107 ASCII letters, digits or `._-`) and `jdwp:PID`. Use 1–65535 for `PORT` and 1–2147483647 for `PID`, without leading zeros.
- Use `adb forward --list` to inspect mappings. Rebinding and removal are scoped to the selected device (`--no-rebind`, `--remove tcp:PORT`, `--remove-all`). Each Client supports up to 128 forwards with 64 concurrent connections each. Device loss, revocation or a Server disconnect closes the affected listeners and connections. Recreate forwards after reconnecting.

Server forwards authorized device services such as shell and file sync, not custom host commands. `adb tcpip`, `adb usb`, `adb connect` and pairing are unsupported. Vendor programs inside `adb shell` depend on phone permissions. Separate `vendor`, `odm` or `oem` ADB services (e.g. `vendor:status`) require exact approval under **ADB 厂商扩展** for one online client and shared device. Up to 16 case-sensitive requests per pair, no wildcards. Changes close that pair's ADB streams. Grants last only for the current lease. Temporary exclusivity, its release and vendor edits require the displayed `leaseRevision`, not the saved assignment `revision`. Refresh and reconfirm after reconnects or permission changes. Already granted temporary rights may survive a brief disconnect.

## Exclusive Linux USB/IP preview

Use `staff-device-server --usbip --host HOST` on native Linux with a local IPv4 address, Python 3.9+, USB device permissions and an authorized phone. Check `adb server-status` for LIBUSB and single-device attach/detach support. The option does not switch an already running ADB server. On supported Linux amd64 Docker hosts (systemd, cgroup v2, recognized device policies), install the matching `staff-device-usb` service once with a fixed upstream. In an existing eligible container with stock adb and a free local ADB port, run `staff-device-client -d --usb-host --server HOST:9528` using that exact endpoint. No per-container USB mounts or Docker API access are required. The console can generate this command when Server USB/IP is enabled; it does not validate the Docker host. A separate legacy path uses a dedicated mounted slot and Client `--usbip`. Do not mix them. Follow the [USB instructions in the matching source tree](../../README.md#linux-usb-独占预览) for receiver setup and return checks. Never expose raw USB/IP or ADB ports. USB traffic reaches the receiver kernel. Use only mutually trusted hosts and containers on an isolated network. You must also trust DNS and the network path; client signatures do not authenticate Server or encrypt traffic.

On the phone host, check for interference from desktop MTP automount. A failed MTP probe can reset the whole device after re-enumeration, even though only the ADB interface was exported. Review desktop and kernel logs and recheck the returned phone’s shell. Server does not change permanent desktop settings or reset USB. On native Linux with one active GNOME login, add `--gnome-automount-guard` to `--usbip` to require a temporary session-wide automount inhibitor during handoff, export and bounded return checks. Requires `/usr/bin/python3` and `python3-dbus`. Failure to acquire protection blocks export. Expiration alone never clears a return warning. This flag does not manage ADB. See [source host operations](../../linux-source/README.md) for the separate, version-specific existing-daemon profile and rollback checks.

**Mixed access (limited preview).** With the same Linux host service, use `staff-device-client -d --mixed --server HOST:9528` instead. Approve this distinct identity (no group) and choose shared or exclusive USB for each phone. The combined gateway lists both, but is not a complete stock ADB server. USB device services use the container's own stock daemon. Use pure `--usb-host` for tools that require native host requests. The mixed control and all data channels use the configured receiver even when no USB phone is assigned. Each change of mode closes that phone's old channels. While any mixed approval exists, even empty, `access.json` uses version 2. Back up before upgrading. Older builds cannot read this file. Explicitly revoking the last mixed approval restores format 1.

The console's Commands page provides local administrator instructions, not remote execution. The receiving host can see USB imports. Its ADB daemon may claim an interface first, and Fastboot can enumerate it. Different ADB ports do not prevent this. On the preview baseline `./staff-device-usb tool-isolation` prints systemd configuration suggestions for managed tools on dedicated VHCI buses. It does not change existing daemons. Use sharing or a dedicated receiver if host tools cannot be isolated. Uninstall leaves kernel modules loaded; removing unused modules is a separate administrator decision.

Approve the separate USB identity explicitly. No groups or remote addresses. The client gets the full ADB interface, including reboot requests, not shared-mode service filtering. Fastboot requires a separate grant and only allows getvar and reboot commands. Register different mode serials in advance. Clearing the devices preserves approval.

Reload browser tabs after upgrading. The web terminal, mirroring and screen actions require the current connection generation (`hostWeb` for ordinary ADB or `usbWeb` for exclusive USB). Reopen sessions and select batch targets again after a connection change. A batch accepts only one entry per physical phone and never switches routes automatically. If the settings command was definitely not dispatched, Server restores the prior backup state. An uncertain result retains the recovery information; check the phone first.

### Web actions during exclusive USB

**Use the same source snapshot for all three components:** new Server `--usbip`, new Client and one matching receiver. Use a freshly rebuilt unified service for `--usb-host` and USB assignments in `--mixed`, or the updated slot `usb-receiver` for Client `--usbip`. Older packages or services can still support USB without these web actions, even with the same version numbers.

For existing unified hosts, schedule maintenance to stop all USB and mixed clients, verify handback and upgrade the service once per host. No per-container service installation or container rebuild is needed.

USB takeover closes existing web sessions, including those via TCP on the same phone. Ordinary sharing and mobile QR access remain suspended. The phone's TCP entry, identity settings and compatibility checks cannot use the USB route.

1. After the phone mounts in Android mode, authorize the container's debugging key on the phone. Wait for a unique matching USB `device` in the container's ADB and a working shell. Android need not be `ready`.
2. Sign in as an administrator. On the original USB card in **Device Management**, reopen read-only mirroring, control or the ADB terminal. Mirroring and control require working scrcpy. Only one controller per phone.
3. End control before setting or restoring charging stay-awake and sleep timeout, individually or in batches. Web actions do not pause client streams, but manual input and automation can interfere.

**Pausing access triggers USB handback.** Old sessions end on access or mode changes (including Fastboot), re-enumeration, transport replacement, disconnection, pause or revocation. Reopen manually after Android is verified again. Nothing is replayed. Screen changes may already have reached the phone; disconnection does not roll them back. Server checks the previous value again on Android before writing and verifies the result, but the check and write are not atomic. Avoid simultaneous changes elsewhere. Restore actions are bound to the backup version at confirmation. If the backup changes, refresh and confirm again.

Client reuses the exact local ADB transport. Each operation uses a separate client-signed channel through the receiver to the fixed Server. The Go service limits each container independently: **40 connections** for control, USB and shared traffic combined, plus **6 separate web connections**. The overall cap of 46 per container includes pending handshakes. Only new connections are rejected at capacity. The receiving Client checks scrcpy-server against a pinned SHA-256 and has no runtime npm dependencies.

The web terminal runs only the phone's Android shell, which is not read-only. This route exposes no host or container shell, file API, general proxy, network or port access, or Docker API.

### Handback and recovery

To return one device, remove its assignment. To return all devices, stop the USB client first. Before stopping the receiver, check `adb devices -l`, `adb -s SERIAL shell echo ok` on the phone host and the device card for any return warning. If a stale row makes `-s` ambiguous, use `-t TRANSPORT_ID` for the verified current `device` row, never a cached number. Neither `stop` nor `attach` success proves handback. Reopen shells, recreate forwards and look up new transport IDs after return. A separately authorized, verified Fastboot connection does not require an Android Shell.

**ADB 35.0.2, single USB row:** a detached device can appear as `unknown` in the long list. The exporter starts a continuous `track-devices-proto-text` check before detaching. It requires an explicit `DETACHED` state on the same serial, USB path and transport, consistent list identity and unchanged physical enumeration. A tracking failure or conflicting evidence stops automatic recovery. This does not make arbitrary `unknown` rows eligible for handback or pair matching. On this path the exporter attempts `attach` at most once.

**Linux phone host only:** after replug, one `device` and one `detached` row may share the same raw serial and `usb:` path. Server requires two distinct, unambiguous transport IDs, no other related rows or conflicting aliases, a unique physical USB device, ADB interface and character node, and the exact serial from the online transport. It rechecks the list and enumeration around these probes. The device card indicates the leftover row; Server never commands or removes it. The receiving Client still requires a unique match.

The exporter independently verifies this pair before detaching only the online transport. Only that handoff can recognize both rows as detached. A conflict or loss of pair tracking closes that phone’s USB stream and stops automatic attach for this handoff. Two detached rows alone do not authorize recovery.

From handoff until Server’s ADB tracking connection ends, the original `detached` transport ID cannot become an online target, even if it becomes the only row. Handback requires a fresh host shell check after the exporter exits. In ordinary sharing without a USB handoff, if the rows swap states, Server can use the new online row only after repeating the full pair checks.

**Development validation, not a release guarantee.** In build9 a Samsung SM-S9260 completed exclusive USB mirroring, control, Android terminal and sleep-timeout changes and restoration. Unassigning it during playback led to a verified fresh shell on the original host. A two-phone batch changed and restored different timeouts with one exclusive phone and one on the original host. The second phone still needed Android authorization for exclusive access; simultaneous exclusive use of both real phones was not verified. Build8 covered a Huawei two-row handoff and return on the phone host only.

Build9 used synthetic phones in isolated VMs for simultaneous exclusive previews, a single mixed Client with an uninterrupted shared Shell and SDK session, Server process failure and restart with the same settings, and a container stop/start. Restart Server externally. After a whole-container restart, start Client again from the container's initialization process. These results do not cover host power loss or later source changes.

For a transport it detached, the exporter checks twice for a detached, idle interface before `attach`. Except on the 35.0.2 single-row path, it may retry an acknowledged `attach` once, never a failed or timed-out one. An ADB row identity conflict (extra related rows beyond the verified set, including aliases, or a serial, `usb:` path or transport mismatch) stops further `attach` attempts for that handoff even if it clears. For a verified pair, losing the pinned USB enumeration also ends automatic attach. On the ordinary single-row path a transient sysfs conflict skips that attempt; later attempts must still match the original enumeration. Do not force `adb reconnect` or restart global ADB. Cancel stale USB debugging prompts after revocation or disconnection; verify the full fingerprint on a fresh request.

If the exporter reports an acknowledged `attach` but still saw a detached, busy interface at its last poll, Server can check the ADB list immediately after exit if the tracker has not reported the device online. If the same transport is still coming online or the read times out, Server can check up to three more times, waiting 3, 5 and 15 seconds after the preceding checks. Each read has a 4-second limit. Conflicts, loss of tracking or a new detach stop these checks. They can catch a missed online update during this window, not a lost handshake reply. They never resend `attach` or replace the fresh host Shell check. Normal tracking continues afterward.

For exclusive ADB, the exporter buffers one standard packet before writing it to the phone. Early USB completions acknowledge buffering only. Disconnects, cancellations and stalled fragments discard incomplete packets without replay. If a physical write is uncertain, the exporter skips automatic `attach`. Check that phone's USB connection before continuing.

**Android USB handback markers** in `--home` grant no access and do not guarantee return:

- Server creates an empty `usb-<serial hash>.pending` before starting the exporter. Creation failure cancels the export. If a failed write leaves a file, or its presence cannot be checked, Server reports a storage warning and requires a new host Shell check before cleanup. In this case cleanup waits at least 5 seconds to avoid a tight re-export loop on repeated flush failures. A leftover marker means a physical write may have been interrupted. It blocks another ADB export, even from an unlisted idle interface.
- At a safe write boundary, if handback still needs verification, Server renames the file to `.returning`. This is not proof of return and does not by itself block an eligible remount. A failed unlisted-interface attempt before `READY` that needs no recheck removes only its own `.pending`.

Restarting with the same `--home` checks both markers even without `--usbip`. If both exist, `.pending` takes precedence. Resuming sharing and web controls **through the phone host's ADB** requires exporter exit, a fresh Shell response on the unique matching online USB transport (including a fresh pair check if applicable) and successful cleanup. A cleanup failure also blocks another ADB export. Check directory permissions and let Server retry; never remove markers manually or run multiple Servers against one directory.

With a matching Client, a receiver disconnect also travels over the live control connection. Server closes only the data channel matching that client, device and mount, even if the data socket never signaled EOF. A missing status row alone does not cause handback. If a close arrives before the data channel is registered, the exporter still requires a complete initial USB/IP import request within about 30 seconds of `READY`. This deadline never applies to an imported idle device. This cannot guarantee that the phone host’s ADB recovers after a lost handshake reply.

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
- The admin-only ADB terminal runs one non-interactive Android shell v2 command per request on the selected phone, not on the host or in a container shell. Limits: 30 seconds and 256 KiB of output. Cancel closes the channel but may not stop a process on Android. Web commands, screen actions and interactive control do not automatically pause clients. Manual input may still affect automation. For [exclusive USB](#web-actions-during-exclusive-usb), use the original USB card, not mobile QR access.

## Shared approvals and permissions

For each connection the server sends a fresh random challenge. The client signs the challenge and request together with its existing Ed25519 private key. Keys are scoped to the server hostname or IP and port, client ADB port and group (including no group). Keep those values unchanged to reuse an approved shared identity. Each new identity needs approval.

- No `--group` means independent access. There is no default group. `--name` is only a display label. Knowing a group name never grants access. Removing the last device from an independent client clears its assignments but keeps approval. Revoke the identity explicitly to require fresh approval.
- The Groups page can create groups before any client connects, generate launch commands and manage offline or online members. New identities still require approval.
- For a new group, select devices and optional USB Fastboot permissions, then approve and create the group in one step. For an existing group, review its members and inherited permissions, then approve and join. Changes apply to all members. Clearing devices keeps membership. Revoke one member without affecting others, or delete the group to revoke everyone in it. Vendor ADB service grants are per client and device, never inherited or persisted.
- The server saves approved fingerprints, groups and independent grants in `access.json` under `--home` (default `~/.staff-device`). Protect and back up this directory together with device profiles and remote registrations. Retain a separate private writable `STAFF_DEVICE_HOME` volume for each client. Do not share keys or bake them into images. Without its original client key, a container needs fresh approval. `stop` ends the session without revoking persistent access. Revoke even offline clients in the console.
- Access is shared by default. Confirm temporary exclusive access for an authorized online client to disconnect other clients' streams for that phone without revoking their grants. Release it in the console to resume sharing. Exclusivity also ends on graceful shutdown, loss of access, lease expiry (about two minutes after disconnection) or a server restart. Manual pauses block **all** clients across USB and remote ADB connections to the same phone. Interrupted commands are not replayed.

## Devices and tools

Explicitly registered remote ADB addresses and confirmed hardware serials survive restarts. A different phone at the same address is blocked until the operator revokes the grants, verifies and re-registers it.

Remote ADB keep-alive is opt-in per registered endpoint, with bulk editing in the local console. For a 10-minute idle cutoff, enable it with the default 180-second interval (range 30–86400 seconds). The host sends a separate lightweight request when idle, without writing to interactive shells. The policy persists; no browser or Client is needed. Automatic reconnect is separate and enabled by default. An assigned phone still gets regular readiness checks even with keep-alive disabled. This does not renew fixed leases or restore interrupted commands.

Mobile access is off by default. Enable it in local Settings and allow only trusted devices to reach its port. Choose one phone and generate a single-use QR invitation (2 minutes, view-only unless explicitly granted control). Keep the code private. Generating a new code invalidates the previous unused code. Pairing grants no admin access. Sessions last up to 8 hours in the current tab. Revoke a session in Settings or close mobile access to revoke all sessions.

## Optional Fastboot recovery

For shared and exclusive USB phones, check the separate Fastboot permission per phone (individually or for a shared group). Only `getvar`, `reboot`, `reboot-bootloader` and `reboot-fastboot` are allowed on the wire. No flashing, erasing or unlocking. Shared `adb reboot bootloader` and `adb reboot fastboot` also require this permission; it does not restrict commands inside a shell. Disabling Fastboot clears grants; a missing tool blocks use without erasing them.

- **Shared TCP:** Check `fastboot devices` on Client and use the current endpoint, e.g. `fastboot -s tcp:127.0.0.1:PORT getvar product`. Using the original USB serial with `-s` may leave the tool waiting. Server uses the host `fastboot` for queries, `reboot` and `reboot-bootloader`. Only `reboot-fastboot` needs Server's optional Node.js `usb` module, a compatible driver and USB access. Server sends that frame once, without retry or CLI fallback.
- **USB/IP:** Use the USB serial for the current mode, not TCP. No Node.js `usb` module is required.

Verify a safe return to Android before switching modes. Concurrent shared commands can report busy. Check `FAILED` and the actual device state, not just the exit code. Never replay an uncertain reboot.

Apache-2.0. See `scrcpy-LICENSE.txt` and `dist/THIRD-PARTY-NOTICES.txt` for third-party components.
