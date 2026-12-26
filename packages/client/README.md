# staff-device-client

A standalone Node.js 24+ client for [Staff Device Bridge](https://github.com/ChineseAStar/staff-device-bridge). Use the stock `adb` CLI from Android Platform Tools. No runtime npm dependencies. Intended for a dedicated Linux container or Windows test environment.

**Use only on a trusted, isolated network. Never expose the bridge directly to the public internet.** There is no server authentication or transport encryption. Anyone on the network path can read or alter admin passwords, tokens, device commands and screen streams.

**Client 0.2.3 and Server 0.2.8 are not published yet.** Upgrade both ends together using verified local packages from the same build, not npm’s `latest`. The device service still uses TCP protocol v2, but the new shared connection requires a matching Server. Existing approvals carry over with the original keys and settings.

## Shared ADB by serial

Install the verified local package in the test environment. Check its checksum against a trusted `SHA256SUMS` first. Use `--help` / `-h` or `--version` / `-v` without starting a client.

```sh
npm install -g --offline ./staff-device-client-0.2.3.tgz
staff-device-client --version
```

To run without a global install, replace `staff-device-client` in the examples with `npx --offline -y --package ./staff-device-client-0.2.3.tgz staff-device-client` from the package directory.

Start **once per environment, before adb or tools that start an ADB daemon**. Replace `HOST` with the reachable phone host address (`HOST:PORT` for a non-default device port; default 9528). Choose one:

```sh
# Independent approval
staff-device-client -d --server HOST

# Or request membership in a permission group
staff-device-client -d --server HOST --group mobile-qa
```

Client listens only on `127.0.0.1` for local ADB requests. Leave the default port **5037** free. If it is in use, Client refuses to start without stopping the existing service. Do not publish this port. For another free port, add e.g. `--adb-port 5038` to launch, `status`, `logs`, `wait-ready` and `stop`, and use `adb -P 5038` for every ADB command. Alternatively set `ANDROID_ADB_SERVER_PORT` consistently for the client and all callers. Keep this separate from the phone host's ADB server.

Have the operator compare the full client SHA256 fingerprint from startup with the request in the console and review the group and device permissions before approval. Then run the following in the same environment, replacing `SERIAL` with the exact serial in the first column:

```sh
adb devices -l
adb -s SERIAL get-state
adb -s SERIAL shell echo ok
adb -s SERIAL shell pm path android
```

Sharing by real serial replaces per-device ADB connections. Only approved, available devices appear. Any `usb:` details describe the phone host; `transport_id` identifies a local connection, not a physical phone. No receiver, USB mount or container privileges are needed. The phone still trusts the host's ADB key. This is not a transparent proxy to the host ADB server. Listing, tracking, shell and file sync are supported.

**Shared ADB is a protocol subset.** Client handles common host requests locally and filters advertised features. Server selects the authorized transport and forwards allowed device requests unchanged. Vendor programs invoked inside `adb shell` depend on phone permissions. Separate vendor services (such as `vendor:status`) require exact per-client, per-device approval; custom host commands are not forwarded. `adb tcpip`, `adb usb`, `adb connect`, pairing and reverse are not supported through shared access. Switching adbd listeners affects the whole phone; it is not the same as forwarding an application port.

### Port forwarding in shared mode

`adb forward` listens **only on `127.0.0.1` in the client environment**, not on the phone host. For a service on the phone's TCP port 8080, `tcp:0` requests a free local port and prints its number. Connect to `127.0.0.1:PORT` in the client environment and substitute that number for `PORT` when removing the forward.

```sh
adb -s SERIAL forward tcp:0 tcp:8080
adb forward --list
adb -s SERIAL forward --remove tcp:PORT
```

- The listener must be `tcp:0` or `tcp:PORT`. The only device targets are `tcp:PORT`, `localabstract:NAME` (1–107 ASCII letters, digits or `._-`) and `jdwp:PID`. Use 1–65535 for `PORT` and 1–2147483647 for `PID`, without leading zeros. **`adb reverse` is not supported.**
- Only the selected device's forwards can be rebound or removed. Use `--no-rebind` to prevent replacement or `adb -s SERIAL forward --remove-all` to clear that device's forwards. Each Client supports up to 128 forwards with 64 concurrent connections each. Device loss, revocation or a Server disconnect closes the affected listeners and connections. Recreate forwards after reconnecting.

## Exclusive Linux USB/IP preview

Both options require Server `--usbip` and an independent Linux client, not a group. Use only mutually trusted systems on an isolated network: USB traffic reaches the Docker host kernel. Do not combine receivers or share credentials.

**One service per Docker host (limited preview).** Install and start the matching [staff-device-usb host service](../../usb-host/README.md) once, with `vhci_hcd` and a fixed Server endpoint. This is for the recognized Linux amd64, systemd 255, cgroup v2 and Docker default policy combination, not arbitrary Docker configurations. It requires a private container `/dev` and a supported UID/capability profile. It provisions individual nodes and temporary runtime permissions without a USB mount, Docker API access or a container rebuild. Leave the local ADB port free, install stock `adb` in the container, then run:

```sh
staff-device-client -d --usb-host --server 192.168.1.100:9528
```

The host service connects to Server; specify the exact configured host and port. `STAFF_DEVICE_USB_HOST=1` is equivalent to `--usb-host`. The client waits for a private service socket in `/dev` and runs its own foreground ADB on loopback. Check the service status, container eligibility, `ADB_PATH`, `/proc` access and port availability on startup errors. Do not run `adb` first. Keep `STAFF_DEVICE_HOME` and `$HOME/.android` private and persistent per environment. No automatic fallback to a slot or shared mode.

**Mixed assignments (limited preview).** With that same host setup, run `staff-device-client -d --mixed --server 192.168.1.100:9528` **instead of** `--usb-host`. Use a matching build of all three packages, no group or USB environment switches. This is a separate approval. Select shared or exclusive USB per phone on the server. Both use one loopback gateway and `adb devices -l`; `status --json` includes `devices[].mode` (`shared` or `usb`). Use `adb -s SERIAL` with multiple devices. Changing a phone's mode closes its existing streams. Wait for handback and a fresh Shell check before sharing it again.

Mixed mode always needs the host service. Client keeps a second, private stock adb on a dynamic loopback port for the granted USB nodes. USB device services do not go through the shared filter, but the combined gateway still supports only a subset of ADB host requests. If your tools need the stock server itself, choose pure `--usb-host`. Keep the entire container trusted. Do not expose either port.

**Existing slot installations only.** Use the verified local Client package on both the Docker host and in the container. The Docker host must trust the server: its USB/IP stream reaches the host kernel. Load `vhci_hcd`, install `usbip` and `mknod`, and supervise `staff-device-client usb-receiver --server HOST --slot lab1 --uid 1000` as root on that host. Wait for the receiver to be ready before starting the container. Use a separate slot per environment; the UID must match the container user. Do not give Docker API access or host privileges to the application.

At container creation use `--user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --device-cgroup-rule='c 189:* rw' -v /dev/staff-device/lab1:/dev/bus/usb:ro -e ADB_LIBUSB=0 -e STAFF_DEVICE_USBIP=1`. Persist private writable volumes for `STAFF_DEVICE_HOME` and `$HOME/.android` per environment. Never copy the host ADB key. See the [USB setup in the matching source tree](../../README.md#linux-usb-独占预览) for deployment and return checks.

Use a dedicated, initially empty ADB server in the container (`adb` on PATH or `ADB_PATH`). Start `staff-device-client -d --server HOST` once with the receiver's endpoint and the environment flag above, or explicitly add `--usbip`.

**Both pure USB options** use the same USB identity, separate from shared access; groups are not supported. Compare fingerprints, approve USB access and authorize the container on the phone. A mount alone is not debugging authorization. The container gets the full ADB interface. Fastboot requires a separate grant for queries and reboots; use the USB serial for that mode from `fastboot devices`, not a TCP registration.

In USB and mixed modes, `-d` supervises the client worker. The reported PID belongs to the worker and changes on restart. After a successful startup, unexpected worker exits trigger a restart after two seconds, at most three times in 60 seconds. Startup failure, `stop` (including during the delay), SIGINT, SIGTERM and a received revocation do not trigger a restart. Recovery rechecks the current assignment and does not replay commands. If the supervisor, receiver or container exits, restart it externally. Use the foreground client without `-d` under an external process manager.

Add or remove phones without rebuilding the container. To return one, unassign it. To return all, run `staff-device-client stop` in the container and confirm Android devices and shells on the phone host before stopping any receiver. The unified service can remain running for other clients. Keep both private directories. To resume sharing, omit `--usbip` and `--usb-host`, unset `STAFF_DEVICE_USBIP` and `STAFF_DEVICE_USB_HOST`, choose a free local ADB port and use a separately approved shared identity.

## Persistent client identity

The server sends a fresh random challenge for each connection. The client signs the challenge and the connection request together with its Ed25519 private key.

Keep the existing `*.key` files in `STAFF_DEVICE_HOME/client` (default `~/.staff-device/client`) to retain the same fingerprint and permissions across upgrades and restarts. Each combination of server address (hostname or IP plus port), local ADB port and scope (pure USB, mixed, independent shared access or a named group) has its own key. Renaming the client does not change it. A missing file creates a new identity that needs approval. If the key cannot be loaded or saved, startup fails rather than using a temporary identity. The server decides what access is authorized.

`--name` is only a display label (default: hostname). Omitting `--group` always requests independent access. Group names are case-sensitive: 1–64 ASCII letters, digits, dots, hyphens or underscores, starting with a letter or digit. Every new group member needs approval, even for a pre-existing group. Devices and optional USB Fastboot grants are shared by all members. Vendor extensions are session-specific and never inherited.

Clearing assignments, including removing the last phone, keeps approval. Removing a device closes only its streams. If the server connection drops, the local shared device list is cleared. Reconnection uses the latest grants and never replays interrupted commands. Temporary exclusivity or a manual pause can also interrupt streams without revoking approval.

## Container startup and stop

Mount a private, writable `STAFF_DEVICE_HOME` volume per environment and restrict it to the runtime account. **Never bake identity files into an image or share them between containers**: anyone with a copy can act as that client. Anyone with access to the local ADB port can operate the granted phones, including shell, file and reboot operations. Use a dedicated environment, not a network namespace shared with untrusted users.

Use `-d` / `--daemon` at container initialization only if your runtime keeps background processes alive. The launcher returns after local startup, not after approval or Android readiness. It prints the process ID, client fingerprint and log path. `logs` shows the last 50 lines from `STAFF_DEVICE_HOME/client/client-<ADB port>.log`, rotated at about 1 MiB with one backup. A second instance for the same ADB port is rejected. Use `status` or `wait-ready` as needed.

If your runtime reaps child processes, supervise the foreground client instead (omit `-d`). To read the background log or stop a client from another shell, use the same account, writable `STAFF_DEVICE_HOME` and ADB port:

```sh
staff-device-client logs
staff-device-client stop
```

`stop` uses a per-process private local credential. Ctrl+C and SIGTERM to the actual client process also shut down gracefully. This closes the shared ADB listener, removes Fastboot registrations and notifies the connected server. It does not kill an existing ADB daemon, delete the client key or revoke persistent permissions. Manage access on the server.

## Check status or wait for Android

In a second shell in the **same environment**, use the same ADB port as the running client. Do not pass `--server`, `--name` or `--group`. These commands query the client lock (Linux abstract socket or Windows named pipe) and check the local ADB device list. For active shared devices, they also send a read-only `echo ok` over the current device channel to verify connectivity. They do not start ADB or request a new approval. Other local users may see device metadata through the lock; it never returns connection credentials.

```sh
staff-device-client status --json
staff-device-client wait-ready --device DEVICE_ID --timeout 180 --json
```

- `status` lists assignments. Replace `DEVICE_ID` with `devices[].id`, a unique ID prefix (at least eight characters) or an exact, case-sensitive `devices[].adb` serial. Prefer the ID across disconnects and phone reboots: `adb` can be empty while offline. Recheck shared device IDs after a Server restart. With multiple assignments, `wait-ready` requires a unique selector. It will not switch to another device while waiting.
- `status` exits 0 for a successful query, even if Android is not ready. `wait-ready` exits 0 only for an approved, online device with a fresh `ready` report, a live bridge and an exact `device` entry in local ADB. A missing client or device can appear during the wait. Timeout (default 180 seconds, positive integer), ambiguity and invalid arguments give a nonzero exit.
- **For reboots**, save the device's nonempty `bootId` from `staff-device-client status --device DEVICE_ID --json` **before** rebooting. After requesting the reboot, run `staff-device-client wait-ready --device DEVICE_ID --after-boot OLD_BOOT_ID --timeout 180`. This also requires a different, nonempty Android boot UUID. Without the flag, the pre-reboot state can satisfy the wait. If the phone does not supply a boot ID, the flag cannot confirm a reboot and the wait times out.

`--json` writes one object to stdout, including on timeout. `state` is `approved`, `pending`, `disconnected` (including stale control data) or `unavailable`. `error` is `null` on success, otherwise `invalid-arguments`, `client-unavailable`, `device-not-found`, `ambiguous-device` or `timeout`. Top-level `ready` requires at least one match and all selected devices ready, including any requested boot change.

```json
{
    "state": "approved",
    "ready": true,
    "devices": [
        {
            "id": "26fa3d83-3b30-4332-b412-3206249e8072",
            "model": "Test_phone",
            "adb": "R58N1234ABC",
            "online": true,
            "adbOnline": true,
            "fastboot": false,
            "status": "ready",
            "bootId": "2d141c17-7278-44bb-8c9d-0ea166b0cea5",
            "ready": true
        }
    ],
    "error": null
}
```

In shared mode, `online` and `status` come from Server, `adb` is the current hardware serial and `adbOnline` also requires a matching local `device` row and a successful channel probe. In USB mode, `online` indicates an Android USB mount, `status` reflects local probes and `adb` is the Android USB serial while mounted. `adbOnline` also requires a matching `device` row in local ADB. In both modes, `fastboot` is a separate availability flag, not Android readiness. Per-device `ready` does not include the `--after-boot` condition. Missing `model`, `adb` or `bootId` is an empty string; missing shared `status` is `unknown`.

Android readiness progresses through checks for shell access (`waiting`), boot completion (`booting`), the package manager (`package`) and first unlock (`locked` or `unconfirmed`). ADB may already work before `ready`; check application-specific prerequisites separately.

After clearing all assignments, a connected, approved client reports `{"state":"approved","ready":false,"devices":[],"error":null}`. This is not a revocation.

## Shared Fastboot and extensions

Optional Fastboot recovery requires explicit permission per USB phone (individual or group) and `fastboot` with TCP registration support (PATH or `FASTBOOT_PATH`). Check `fastboot devices`, then use the listed port in `fastboot -s tcp:127.0.0.1:PORT getvar product`. The bridge supports `getvar`, `reboot`, and `reboot bootloader`, not flashing. Registration uses the local user profile, not the ADB server port. Do not share this profile between test environments.

The host operator can register different Bootloader and Fastbootd serials for the phone; when they differ, the reported `is-userspace` value must match. A host restart keeps the registration. ADB authorization on the phone is still required.

Vendor ADB services and Fastboot diagnostic requests are disabled by default. The operator must approve exact requests per client and device. Fastboot extensions require the host's optional USB module, a compatible driver and separate Fastboot access. No DATA transfers or arbitrary USB forwarding. Changing the grant can interrupt existing streams.
