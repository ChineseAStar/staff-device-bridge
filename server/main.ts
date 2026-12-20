#!/usr/bin/env node
import { parseArgs } from "node:util";
import pkg from "../packages/server/package.json" with { type: "json" };
import { createServer } from "node:tls";
import { X509Certificate, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { generate } from "selfsigned";
import { loadSettings } from "./settings.js";
import { Devices } from "./devices.js";
import { Sessions } from "./session.js";
import { portNumber } from "../shared/adb.js";
import { fingerprint, protocolVersion } from "../shared/wire.js";
import { usbAvailable } from "./fastboot-usb.js";
import { admin } from "./admin.js";

const { values } = parseArgs({
    options: { help: { type: "boolean" }, version: { type: "boolean" } },
});
if (values.version) {
    console.log(pkg.version);
    process.exit(0);
}
if (values.help) {
    console.log(`Usage: staff-device-server [--help] [--version]

Start Staff Device Bridge and open the private Admin URL on this computer.
Settings: STAFF_DEVICE_HOME (default ~/.staff-device)
Listeners: WEB_PORT (loopback, 9527), DEVICE_HOST (127.0.0.1), DEVICE_PORT (9528)
Optional tool overrides: ADB_PATH, FASTBOOT_PATH, SCRCPY_SERVER_PATH`);
    process.exit(0);
}
console.log(`Staff Device Bridge Server ${pkg.version} (protocol v${protocolVersion})`);
const home = resolve(process.env.STAFF_DEVICE_HOME || resolve(homedir(), ".staff-device"));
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
const port = portNumber(process.env.DEVICE_PORT, 9528);
const web = portNumber(process.env.WEB_PORT, 9527);
const secret = randomBytes(32).toString("hex");
const devices: Devices = new Devices(
    portNumber(process.env.ANDROID_ADB_SERVER_PORT, 5037),
    () => {
        sessions.sync();
        webUI.refresh();
    },
    home,
);
const sessions = new Sessions(devices);
const { host, tools } = await loadSettings(home, ({ adb, fastboot }) => {
    if (adb.path) process.env.ADB_PATH = adb.path;
    else delete process.env.ADB_PATH;
    if (devices.fastboot && !fastboot.path) sessions.disableFastboot();
    devices.configure(Boolean(adb.path), fastboot.path);
});
const webUI = admin(devices, sessions, web, secret, pin, `${host}:${port}`, tools, nativeUsb);
const tls = createServer({ key, cert, minVersion: "TLSv1.3", handshakeTimeout: 8000 }, socket =>
    sessions.accept(socket),
);
tls.maxConnections = 256;
tls.listen(port, host, () => console.log(`Client: --server ${host}:${port} --pin ${pin}`));
webUI.http.listen(web, "127.0.0.1", () => console.log(`Admin: http://127.0.0.1:${web}/#${secret}`));
