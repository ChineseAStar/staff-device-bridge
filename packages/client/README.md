# staff-device-client

A standalone Node.js 24+ client for [Staff Device Bridge](https://github.com/ChineseAStar/staff-device-bridge). Requires Android Platform Tools (`adb` in PATH or `ADB_PATH`). No runtime npm dependencies. Intended for a dedicated Linux container or Windows test environment.

After checking the publisher and release, run in a dedicated environment:

```sh
npx -y staff-device-client@0.4.0 --server HOST:9528 --pin CERTIFICATE_SHA256_HEX --name test-1
```

Before public release, replace `npx -y staff-device-client@0.4.0` with `npx --offline -y --package ./staff-device-client-0.4.0.tgz staff-device-client` using a verified tarball. Use `--help` or `--version` without starting ADB.

Get the host and certificate pin from the operator over a trusted channel. Compare the **client** fingerprint printed to stderr with the pending request in the local management page before approving. Leave this process running. After approval, use `adb devices` and `adb -s 127.0.0.1:PORT shell`. Each authorized device has a separate loopback address. No private keys are installed, and a new process needs new approval.

Use one client per ADB server (`--adb-port` or `ANDROID_ADB_SERVER_PORT`, default 5037). Do not use a shared ADB server, a public template with untrusted users, or the host ADB server that manages the physical devices. Anyone with shell access to this execution environment can operate the approved phones. The client does not block other network paths or remove existing devices.

Optional Fastboot recovery requires separate approval per USB phone and `fastboot` with TCP registration support (PATH or `FASTBOOT_PATH`). Use `fastboot devices`, then `fastboot -s tcp:127.0.0.1:PORT getvar product`. The bridge supports `getvar`, `reboot`, and `reboot bootloader`, not flashing. Registration uses the local user profile, not the ADB server port. Do not share this profile between test environments.

Within one running client and assignment, the same ADB address is reused after re-enumeration. The host operator can register different Bootloader and Fastbootd serials for the phone; when they differ, the reported `is-userspace` value must match. A host restart keeps the registration but requires a new approval. ADB authorization on the phone is still required.

Watch stderr for the short device ID and Android status: `waiting` (shell), `booting`, `package` (package manager), `locked` (first unlock required), `unconfirmed` (unlock state unknown), or `ready`. ADB may already be usable for diagnosis before `ready`; check application-specific prerequisites separately. Interrupted commands are not replayed.

Vendor ADB services and Fastboot diagnostic requests are disabled by default. The operator must approve exact requests per client and device. Fastboot extensions require the host's optional USB module, a compatible driver and separate Fastboot access. No DATA transfers or arbitrary USB forwarding. Changing the grant can interrupt existing streams.
