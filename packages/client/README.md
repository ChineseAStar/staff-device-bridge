# staff-device-client

A standalone Node.js 24+ client for [Staff Device Bridge](https://github.com/ChineseAStar/staff-device-bridge). Requires Android Platform Tools (`adb` in PATH or `ADB_PATH`). No runtime npm dependencies. Intended for a dedicated Linux container or Windows test environment.

After checking the publisher and release, choose one command in a dedicated environment:

```sh
# Independent client
npx -y staff-device-client@0.2.0 --server HOST:9528 --name test-1

# Request membership in a permission group
npx -y staff-device-client@0.2.0 --server HOST:9528 --name test-1 --group mobile-qa
```

`--name` is a display label only (default: hostname). Omitting `--group` always requests independent access, even if the name matches a group. A group request does not grant access by itself. Use 1–64 ASCII letters, digits, dots, hyphens or underscores, starting with a letter or digit. **Upgrade the server to 0.2.0 or later first.** The client always signs a persistent identity request, even without a group, and cannot fall back to a legacy session.

Before public release, replace `npx -y staff-device-client@0.2.0` with `npx --offline -y --package ./staff-device-client-0.2.0.tgz staff-device-client` using a verified tarball. Use `--help` / `-h` or `--version` / `-v` without starting ADB.

The default device port is 9528. No prompt or manual PIN is required. By default the first TLS connection is trusted and its certificate fingerprint saved per host and port under `STAFF_DEVICE_HOME/client` (default `~/.staff-device/client`). A changed certificate stops the client. **First contact must be trusted.** For untrusted networks or ephemeral containers, preconfigure `--pin SHA256_HEX` using the host operator's `staff-device-server --show-pin` output from a trusted channel. An explicit pin applies only to this run and does not overwrite the saved record.

Before approving a request on the local management page, verify the requested group and compare the **client** fingerprint with the SHA256 printed to stderr. Leave this process running. After approval, use `adb devices` and `adb -s 127.0.0.1:PORT shell`. Each authorized device has a separate loopback address.

Each new identity needs one approval, including when joining an existing group. Group devices and optional USB Fastboot permissions are shared and updated together. Vendor extensions are session-specific and never inherited. Device access is shared by default. The operator may temporarily give one client exclusive access or pause all clients for manual control. These actions can disconnect existing streams without revoking approval; interrupted commands are not replayed.

## Persistent client identity

The client stores a private Ed25519 key (`*.key`) under `STAFF_DEVICE_HOME/client`, separate from the server certificate pin. Each combination of server host and port, local ADB port and group (including no group) has its own key. Renaming the client does not change it. Keeping the file across process or container restarts preserves the fingerprint; a missing file creates a new identity that needs approval. If the key cannot be loaded or saved, startup fails rather than using a temporary identity. The server decides what access is authorized.

Use one client per ADB server (`--adb-port` or `ANDROID_ADB_SERVER_PORT`, default 5037). Do not use a shared ADB server, a public template with untrusted users, or the host ADB server that manages the physical devices. Anyone with shell access to this execution environment can operate the approved phones. The client does not block other network paths or remove existing devices.

## Non-interactive container startup and stop

Mount a private, writable volume at `STAFF_DEVICE_HOME` (default `~/.staff-device`) for each client environment. Restrict access to the runtime account. **Never bake identity files into an image or share them between containers**: anyone with a copy can act as that client. `--pin` does not replace the client key.

Start once at container initialization, not on every shell invocation. If your runtime keeps background processes alive:

```sh
nohup npx -y staff-device-client@0.2.0 --server 192.168.1.100 </dev/null >"$HOME/staff-device-client.log" 2>&1 &
```

Otherwise supervise the foreground client. To stop it from another shell, use the same account, writable `STAFF_DEVICE_HOME` and ADB port:

```sh
npx -y staff-device-client@0.2.0 stop
```

`stop` uses a per-process private local credential. Ctrl+C and SIGTERM to the actual client process also shut down gracefully. This removes the client's local registrations and notifies the connected server. It does not kill ADB, delete the client key or revoke persistent permissions. Manage access on the server.

## Check status or wait for Android

In a second shell in the **same environment**, use the same ADB port as the running client. Do not pass `--server`, `--name`, `--group` or `--pin`. These commands only read the local client lock (Linux abstract socket or Windows named pipe) and the existing local ADB device list. They do not start ADB or request a new approval. Other local users may see device metadata through the lock; it never returns connection credentials.

```sh
npx -y staff-device-client@0.2.0 status --json
npx -y staff-device-client@0.2.0 wait-ready --timeout 180 --device 127.0.0.1:PORT --json
```

- `status` lists the current assignments. `--device` selects a full device ID, a unique ID prefix (at least eight characters) or an exact loopback ADB address. With multiple assignments `wait-ready` requires a unique selector. It will not switch to a different device while waiting.
- `status` exits 0 for a successful query, even if Android is not ready. `wait-ready` exits 0 only for an approved, online device with a fresh `ready` report, a live bridge and an exact `device` entry in local ADB. A missing client or device can appear during the wait. Timeout (default 180 seconds, positive integer), ambiguity and invalid arguments give a nonzero exit.
- **For reboots**, save the device's nonempty `bootId` from `status --device ID --json` **before** rebooting. After requesting the reboot, run `wait-ready --device ID --after-boot OLD_BOOT_ID --timeout 180`. This also requires a different, nonempty Android boot UUID. Without the flag, the pre-reboot state can satisfy the wait. If the phone or an older server does not supply a boot ID, the flag cannot confirm a reboot and the wait times out.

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

`online` and `status` come from the server; `adbOnline` confirms the local bridge and ADB. Per-device `ready` describes current readiness independent of `--after-boot`. Missing `model`, `adb` or `bootId` is an empty string; missing `status` is `unknown`.

## Device modes and extensions

Optional Fastboot recovery requires explicit permission per USB phone (individual or group) and `fastboot` with TCP registration support (PATH or `FASTBOOT_PATH`). Use `fastboot devices`, then `fastboot -s tcp:127.0.0.1:PORT getvar product`. The bridge supports `getvar`, `reboot`, and `reboot bootloader`, not flashing. Registration uses the local user profile, not the ADB server port. Do not share this profile between test environments.

Within one running client and assignment, the same ADB address is reused after re-enumeration. The host operator can register different Bootloader and Fastbootd serials for the phone; when they differ, the reported `is-userspace` value must match. A host restart keeps the registration. ADB authorization on the phone is still required.

Watch stderr for the short device ID and Android status: `waiting` (shell), `booting`, `package` (package manager), `locked` (first unlock required), `unconfirmed` (unlock state unknown), or `ready`. ADB may already be usable for diagnosis before `ready`; check application-specific prerequisites separately. Interrupted commands are not replayed.

Vendor ADB services and Fastboot diagnostic requests are disabled by default. The operator must approve exact requests per client and device. Fastboot extensions require the host's optional USB module, a compatible driver and separate Fastboot access. No DATA transfers or arbitrary USB forwarding. Changing the grant can interrupt existing streams.
