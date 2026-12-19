# staff-device-client

A standalone Node.js 24+ client for Staff Device. Requires Android Platform Tools (`adb` in PATH or `ADB_PATH`). No Chat AI or MCP dependency. Intended for a dedicated Linux container or Windows test environment.

```sh
npx staff-device-client@0.2.0 --server HOST:9528 --pin CERTIFICATE_SHA256_HEX --name test-1
```

Get the host and certificate pin from the operator over a trusted channel. Compare the **client** fingerprint printed to stderr with the pending request in the local management page before approving. Leave this process running. After approval, use `adb devices` and `adb -s 127.0.0.1:PORT shell`. Each authorized device has a separate loopback address. No private keys are installed, and a new process needs new approval.

Use one client per ADB server (`--adb-port` or `ANDROID_ADB_SERVER_PORT`, default 5037). Do not use a shared ADB server, a public template with untrusted users, or the host ADB server that manages the physical devices. Anyone with shell access to this execution environment can operate the approved phones. The client does not block other network paths or remove existing devices.

Optional Fastboot recovery requires separate approval per USB phone and `fastboot` with TCP registration support (PATH or `FASTBOOT_PATH`). Use `fastboot devices`, then `fastboot -s tcp:127.0.0.1:PORT getvar product`. The bridge supports `getvar`, `reboot`, and `reboot bootloader`, not flashing. Registration uses the local user profile, not the ADB server port. Do not share this profile between test environments.
