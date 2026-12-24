# staff-device-client

A standalone Node.js 24+ client for [Staff Device Bridge](https://github.com/ChineseAStar/staff-device-bridge). Requires Android Platform Tools (`adb` in PATH or `ADB_PATH`). No runtime npm dependencies. Intended for a dedicated Linux container or Windows test environment.

**Use only on a trusted, isolated network. Never expose the bridge directly to the public internet.** There is no server authentication or transport encryption. Anyone on the network path can read or alter admin passwords, tokens, device commands and screen streams.

**Protocol v2 requires Client 0.2.1+ and Server 0.2.3+.** Device protocol v2 uses TCP (default port 9528) and is incompatible with v1. TLS, certificates, `--pin` and `--show-pin` are no longer supported. Neither side automatically reads, migrates or deletes old certificate or `.pin` files.

For **shared mode**, check the publisher and release, then choose one command in a dedicated environment:

```sh
# Independent client
npx -y staff-device-client@latest --server HOST:9528 --name test-1

# Request membership in a permission group
npx -y staff-device-client@latest --server HOST:9528 --name test-1 --group mobile-qa
```

`--name` is a display label only (default: hostname). Omitting `--group` always requests independent access, even if the name matches a group. A group request does not grant access by itself. Use 1–64 ASCII letters, digits, dots, hyphens or underscores, starting with a letter or digit.

Before public release, replace `npx -y staff-device-client@latest` with `npx --offline -y --package ./staff-device-client-0.2.3.tgz staff-device-client` using a verified tarball. Use `--help` / `-h` or `--version` / `-v` without starting ADB.

Before approving a request on the local management page, verify the requested group and compare the **client** fingerprint with the SHA256 printed to stderr. Leave this process running. After approval, use `adb devices` and `adb -s 127.0.0.1:PORT shell`. Each authorized device has a separate loopback address.

Each new identity needs one approval, including when joining an existing group. Group devices and optional USB Fastboot permissions are shared and updated together. Vendor extensions are session-specific and never inherited. Device access is shared by default. The operator may temporarily give one client exclusive access or pause all clients for manual control. These actions can disconnect existing streams without revoking approval; interrupted commands are not replayed.

## Shared ADB by serial (preview)

Use matching verified local packages from the same build. On the phone host, start the ordinary Server. In a dedicated container, before any local adb daemon starts, run `staff-device-client -d --adb-server --server HOST` (optional `--group NAME`). No USB mount or host receiver is required. This reuses the existing shared identity and approvals. A busy loopback port fails startup without stopping the other service. Do not publish this port. The network trust requirements still apply.

Use `adb devices -l` and `adb -s SERIAL shell echo ok` after approval. Use `devices[].id` from `status --json` for `wait-ready`. The USB metadata describes the phone host, not local USB nodes. Device lists, tracking and selected device services are supported; this is not a transparent daemon proxy. Server management commands and forward/reverse are unavailable. To revert, run `staff-device-client stop` and restart without `--adb-server`.

## Exclusive Linux USB preview (0.2.3, Server 0.2.8+)

Use the verified local Client package on both the Docker host and in the container, not `@latest`. Check the trusted `SHA256SUMS` first. Use isolated, trusted machines only. The Docker host must trust the server: its USB/IP stream reaches the host kernel. Load `vhci_hcd`, install `usbip` and `mknod`, and supervise `staff-device-client usb-receiver --server HOST --slot lab1 --uid 1000` as root on that host. Wait for the receiver to be ready before starting the container. Use a separate slot per environment; the UID must match the container user. Do not give Docker API access or host privileges to the application.

At container creation use `--user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --device-cgroup-rule='c 189:* rw' -v /dev/staff-device/lab1:/dev/bus/usb:ro -e ADB_LIBUSB=0 -e STAFF_DEVICE_USBIP=1`. Persist separate, private, writable volumes for `STAFF_DEVICE_HOME` and `$HOME/.android` per environment. Never copy the host ADB key. Inside the container run `staff-device-client -d --server HOST` once (same endpoint; use `--usbip` if the environment flag is unset). The USB identity is separate from shared mode; no groups. Compare fingerprints, approve USB access and authorize the container on the phone. Use `adb devices -l` and `fastboot devices` with real serials, not loopback registrations. In USB mode `status` reports the Android serial in `adb`; mounted does not mean authorized. Add or remove devices without restarting the container; clearing all assignments keeps approval. Only revoking the identity removes it. See the [setup and limitations](https://github.com/ChineseAStar/staff-device-bridge/blob/codex-cloud/README.md).

In USB mode only, `-d` supervises the client worker. The reported PID belongs to the worker and changes on restart. After a successful startup, unexpected worker exits trigger a restart after two seconds, at most three times in 60 seconds. Startup failure, `stop` (including during the delay), SIGINT, SIGTERM and a received revocation do not trigger a restart. Recovery rechecks the current assignment and does not replay commands. If the supervisor, receiver or container exits, restart it externally. Use the foreground client without `-d` under an external process manager.

For acceptance, use the device ID from `staff-device-client status --json` with `staff-device-client wait-ready --device ID --timeout 180`. Use the matching real USB serial with `adb -s SERIAL shell echo ok` and `adb -s SERIAL shell pm path android`. For Fastboot, use the verified serial for that mode, not `fastboot connect`.

To return one phone, unassign it. To return all, run `staff-device-client stop` in the container and confirm the Android devices and shells on the phone host before stopping that slot’s receiver. Keep both private volumes. To resume shared mode, omit `--usbip`, unset `STAFF_DEVICE_USBIP` and use a separately approved shared identity.

## Persistent client identity

The server sends a fresh random challenge for each connection. The client signs the challenge and the connection request together with its Ed25519 private key.

Keep the existing `*.key` files in `STAFF_DEVICE_HOME/client` (default `~/.staff-device/client`) to retain the same fingerprint and permissions across upgrades and restarts. Each combination of server address (hostname or IP plus port), local ADB port and scope (USB, independent shared access or a named group) has its own key. Renaming the client does not change it. A missing file creates a new identity that needs approval. If the key cannot be loaded or saved, startup fails rather than using a temporary identity. The server decides what access is authorized.

Use one client per ADB server (`--adb-port` or `ANDROID_ADB_SERVER_PORT`, default 5037). Do not use a shared ADB server, a public template with untrusted users, or the host ADB server that manages the physical devices. Anyone with shell access to this execution environment can operate the approved phones. The client does not block other network paths or remove existing devices.

## Non-interactive container startup and stop

The `@latest` examples below are for shared mode. For USB, use the verified local client and select devices by ID.
Mount a private, writable volume at `STAFF_DEVICE_HOME` (default `~/.staff-device`) for each client environment. Restrict access to the runtime account. **Never bake identity files into an image or share them between containers**: anyone with a copy can act as that client.

Start once at container initialization, not on every shell invocation. If your runtime keeps background processes alive, use `-d` / `--daemon` (Client 0.2.2+):

```sh
npx -y staff-device-client@latest -d --server 192.168.1.100:9528
npx -y staff-device-client@latest logs
```

The launcher returns after local startup, not after approval or Android readiness. It prints the process ID, client fingerprint and log path. `logs` shows the last 50 lines from `STAFF_DEVICE_HOME/client/client-<ADB port>.log`, rotated at about 1 MiB with one backup. A second instance for the same ADB port is rejected. Use `status` or `wait-ready` as needed.

If your runtime reaps child processes, supervise the foreground client instead (omit `-d`). To stop it from another shell, use the same account, writable `STAFF_DEVICE_HOME` and ADB port:

```sh
npx -y staff-device-client@latest stop
```

`stop` uses a per-process private local credential. Ctrl+C and SIGTERM to the actual client process also shut down gracefully. This removes the client's local registrations and notifies the connected server. It does not kill ADB, delete the client key or revoke persistent permissions. Manage access on the server.

## Check status or wait for Android

In a second shell in the **same environment**, use the same ADB port as the running client. Do not pass `--server`, `--name` or `--group`. These commands only read the local client lock (Linux abstract socket or Windows named pipe) and the existing local ADB device list. They do not start ADB or request a new approval. Other local users may see device metadata through the lock; it never returns connection credentials.

```sh
npx -y staff-device-client@latest status --json
npx -y staff-device-client@latest wait-ready --timeout 180 --device 127.0.0.1:PORT --json
```

- `status` lists the current assignments. `--device` selects a full device ID, a unique ID prefix (at least eight characters) or an exact loopback ADB address. With multiple assignments `wait-ready` requires a unique selector. It will not switch to a different device while waiting.
- `status` exits 0 for a successful query, even if Android is not ready. `wait-ready` exits 0 only for an approved, online device with a fresh `ready` report, a live bridge and an exact `device` entry in local ADB. A missing client or device can appear during the wait. Timeout (default 180 seconds, positive integer), ambiguity and invalid arguments give a nonzero exit.
- **For reboots**, save the device's nonempty `bootId` from `status --device ID --json` **before** rebooting. After requesting the reboot, run `wait-ready --device ID --after-boot OLD_BOOT_ID --timeout 180`. This also requires a different, nonempty Android boot UUID. Without the flag, the pre-reboot state can satisfy the wait. If the phone does not supply a boot ID, the flag cannot confirm a reboot and the wait times out.

`--json` writes one object to stdout, including on timeout. `state` is `approved`, `pending`, `disconnected` (including stale control data) or `unavailable`. `error` is `null` on success, otherwise `invalid-arguments`, `client-unavailable`, `device-not-found`, `ambiguous-device` or `timeout`. Top-level `ready` requires at least one match and all selected devices ready, including any requested boot change.

```json
{
    "state": "approved",
    "ready": true,
    "devices": [
        {
            "id": "26fa3d83-3b30-4332-b412-3206249e8072",
            "model": "Test_phone",
            "adb": "127.0.0.1:41001",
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

The JSON example shows shared mode, where `online` and `status` come from the server. In USB mode these describe the container mount and local probes, and `adb` is the Android USB serial while mounted. `adbOnline` also requires local ADB to report `device`. Per-device `ready` describes current readiness independent of `--after-boot`. Missing `model`, `adb` or `bootId` is an empty string; missing `status` is `unknown`.

## Shared mode: device modes and extensions

Optional Fastboot recovery requires explicit permission per USB phone (individual or group) and `fastboot` with TCP registration support (PATH or `FASTBOOT_PATH`). Use `fastboot devices`, then `fastboot -s tcp:127.0.0.1:PORT getvar product`. The bridge supports `getvar`, `reboot`, and `reboot bootloader`, not flashing. Registration uses the local user profile, not the ADB server port. Do not share this profile between test environments.

Within one running client and assignment, the same ADB address is reused after re-enumeration. The host operator can register different Bootloader and Fastbootd serials for the phone; when they differ, the reported `is-userspace` value must match. A host restart keeps the registration. ADB authorization on the phone is still required.

Watch stderr for the short device ID and Android status: `waiting` (shell), `booting`, `package` (package manager), `locked` (first unlock required), `unconfirmed` (unlock state unknown), or `ready`. ADB may already be usable for diagnosis before `ready`; check application-specific prerequisites separately. Interrupted commands are not replayed.

Vendor ADB services and Fastboot diagnostic requests are disabled by default. The operator must approve exact requests per client and device. Fastboot extensions require the host's optional USB module, a compatible driver and separate Fastboot access. No DATA transfers or arbitrary USB forwarding. Changing the grant can interrupt existing streams.
