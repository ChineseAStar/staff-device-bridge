#!/usr/bin/env node
import { prepareWsl, detectSources, localPath } from "./wsl.js";
import { serverOptions } from "./cli.js";
import { clientCommand, clientVersion } from "../shared/client.js";
import pkg from "../packages/server/package.json" with { type: "json" };
import { createServer } from "node:net";
import { mkdir } from "node:fs/promises";
import { ipv4Interfaces, loadSettings } from "./settings.js";
import { Devices } from "./devices.js";
import { inhibitAutomount } from "./automount.js";
import { Sessions } from "./session.js";
import { usbWebCapacity } from "./usb-web.js";
import { protocolVersion } from "../shared/wire.js";
import { admin } from "./admin.js";
import { AdminAuth } from "./admin-auth.js";

const { home, web, adbPort, listInterfaces, usbip, automountGuard } = serverOptions();
// Internal contract with linux-source/source.py. Never fall back to a
// discovered CLI or a Windows handoff when the launcher pins a daemon.
const managedAdb = process.env.STAFF_ADB_PIN !== undefined;
if (
    managedAdb &&
    (!automountGuard ||
        adbPort !== 5037 ||
        !process.env.ADB_PATH?.endsWith("/linux-source/existing_adb.py") ||
        !/^[1-9]\d*:[1-9]\d*:[1-9]\d*$/.test(process.env.STAFF_ADB_PIN!))
)
    throw Error("Invalid managed ADB profile");
const sources = await prepareWsl(home, adbPort, listInterfaces);
if (listInterfaces) {
    for (const { name, host } of ipv4Interfaces()) console.log(`${host}\t${name}`);
    process.exit(0);
}
console.log(`Staff Device Bridge Server ${pkg.version} (protocol v${protocolVersion})`);
await mkdir(home, { recursive: true, mode: 0o700 });
const auth = await AdminAuth.open(home);
const devices: Devices = new Devices(
    adbPort,
    () => {
        sessions.sync();
        webUI.refresh();
    },
    home,
    managedAdb,
);
if (usbip) {
    if (process.platform !== "linux") throw Error("--usbip requires the native Linux server");
    // Affects only new daemons. Never kill a running ADB service to change its backend.
    process.env.ADB_LIBUSB = "1";
    console.log("USB/IP preview enabled. Only approve trusted, isolated Docker hosts.");
}
const sessions: Sessions = new Sessions(
    devices,
    home,
    usbip ? () => webUI.refresh() : undefined,
    automountGuard ? inhibitAutomount : undefined,
);
// A locked wrapper going missing must never redirect a pending inspection
// or export to a different adb on PATH.
const pinnedAdb = managedAdb ? process.env.ADB_PATH : undefined;
const tools = await loadSettings(
    home,
    ({ config, resolved: { adb, fastboot } }) => {
        if (adb.path || pinnedAdb) process.env.ADB_PATH = adb.path || pinnedAdb;
        else delete process.env.ADB_PATH;
        devices.configure(Boolean(adb.path), fastboot.path);
        // A missing executable blocks use but isn't a request to erase saved grants.
        if (!fastboot.path) sessions.suspendFastboot(config.fastboot === false && !fastboot.locked);
    },
    sources ? { sources, localPath, detect: () => detectSources(adbPort) } : undefined,
);
const { host, port } = tools.network;
if (port === web || port === adbPort) {
    console.error("Choose distinct ports for --port, --web-port and --adb-port.");
    process.exit(1);
}
const webUI = admin(devices, sessions, web, auth, `${host}:${port}`, tools);
const bridge = createServer(socket => sessions.accept(socket));
bridge.maxConnections = 256 + (usbip ? usbWebCapacity : 0);
function bindError(address: string, error: NodeJS.ErrnoException) {
    console.error(
        `Cannot listen on ${address} (${error.code}). Check --list-interfaces and choose an unused port.`,
    );
    process.exit(1);
}
bridge.once("error", error => bindError(`${host}:${port}`, error));
webUI.http.once("error", error => bindError(`127.0.0.1:${web}`, error));
bridge.listen(port, host, () => {
    const all = host === "0.0.0.0";
    console.log(`Device service: ${host}:${port}`);
    if (all) console.warn("Listening on all IPv4 interfaces. Restrict access to trusted hosts.");
    if (host !== "127.0.0.1")
        console.warn("HTTP and TCP are unencrypted. Use only on a trusted isolated network.");
    console.log(`Use the matching staff-device-client@${clientVersion}.`);
    const addresses = all ? ipv4Interfaces() : [{ host, name: "" }];
    for (const address of addresses) {
        if (address.name) console.log(`${address.name} (${address.host})`);
        const endpoint = `${address.host}:${port}`;
        console.log(`Client: ${clientCommand(endpoint)}`);
        console.log(`Client (background): ${clientCommand(endpoint, false, "", true)}`);
    }
});
await webUI.remote.start();
webUI.http.listen(web, "127.0.0.1", () => {
    console.log(`Admin: ${webUI.url}`);
    for (const origin of webUI.remote.view(true).sites) console.log(`Remote admin: ${origin}/`);
});
