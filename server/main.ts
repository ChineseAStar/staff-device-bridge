#!/usr/bin/env node
import { serverOptions } from "./cli.js";
import { clientCommand } from "../shared/client.js";
import pkg from "../packages/server/package.json" with { type: "json" };
import { createServer } from "node:tls";
import { X509Certificate } from "node:crypto";
import { resolve } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { generate } from "selfsigned";
import { ipv4Interfaces, loadSettings } from "./settings.js";
import { Devices } from "./devices.js";
import { Sessions } from "./session.js";
import { fingerprint, protocolVersion } from "../shared/wire.js";
import { usbAvailable } from "./fastboot-usb.js";
import { admin } from "./admin.js";
import { AdminAuth } from "./admin-auth.js";

const { home, web, adbPort } = serverOptions();
console.log(`Staff Device Bridge Server ${pkg.version} (protocol v${protocolVersion})`);
async function identity() {
    await mkdir(home, { recursive: true, mode: 0o700 });
    const path = resolve(home, "identity.json");
    try {
        return JSON.parse(await readFile(path, "utf8")) as { key: string; cert: string };
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const pems = await generate([{ name: "commonName", value: "Staff Device Bridge" }], {
        keyType: "ec",
        algorithm: "sha256",
        notAfterDate: new Date(Date.now() + 3650 * 86400000),
    });
    const tls = { key: pems.private, cert: pems.cert };
    await writeFile(path, JSON.stringify(tls), { mode: 0o600, flag: "wx" });
    return tls;
}
const { key, cert } = await identity();
const nativeUsb = await usbAvailable();
const pin = fingerprint(new X509Certificate(cert).raw);
const auth = await AdminAuth.open(home);
const devices: Devices = new Devices(
    adbPort,
    () => {
        sessions.sync();
        webUI.refresh();
    },
    home,
);
const sessions = new Sessions(devices, home);
const tools = await loadSettings(home, ({ config, resolved: { adb, fastboot } }) => {
    if (adb.path) process.env.ADB_PATH = adb.path;
    else delete process.env.ADB_PATH;
    devices.configure(Boolean(adb.path), fastboot.path);
    // A missing executable blocks use but isn't a request to erase saved grants.
    if (!fastboot.path) sessions.suspendFastboot(config.fastboot === false && !fastboot.locked);
});
const { host, port } = tools.network;
if (port === web || port === adbPort) {
    console.error("Choose distinct ports for --port, --web-port and --adb-port.");
    process.exit(1);
}
const webUI = admin(devices, sessions, web, auth, pin, `${host}:${port}`, tools, nativeUsb, home);
const tls = createServer({ key, cert, minVersion: "TLSv1.3", handshakeTimeout: 8000 }, socket =>
    sessions.accept(socket),
);
tls.maxConnections = 256;
function bindError(address: string, error: NodeJS.ErrnoException) {
    console.error(
        `Cannot listen on ${address} (${error.code}). Check --list-interfaces and choose an unused port.`,
    );
    process.exit(1);
}
tls.once("error", error => bindError(`${host}:${port}`, error));
webUI.http.once("error", error => bindError(`127.0.0.1:${web}`, error));
tls.listen(port, host, () => {
    const all = host === "0.0.0.0";
    console.log(`Device service: ${host}:${port}`);
    if (all) console.warn("Listening on all IPv4 interfaces. Restrict access to trusted hosts.");
    console.log(`Server SHA256 (optional --pin): ${pin}`);
    const addresses = all ? ipv4Interfaces() : [{ host, name: "" }];
    for (const address of addresses) {
        if (address.name) console.log(`${address.name} (${address.host})`);
        console.log(`Client: ${clientCommand(`${address.host}:${port}`)}`);
    }
});
await webUI.remote.start();
webUI.http.listen(web, "127.0.0.1", () => {
    console.log(`Admin: ${webUI.url}`);
    for (const site of webUI.remote.view(true).sites) {
        console.log(`Remote admin: ${site.origin}/`);
        console.log(`Admin HTTPS certificate SHA256: ${site.fingerprint}`);
    }
});
