import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../packages/server/package.json" with { type: "json" };
import { portNumber } from "../shared/adb.js";

// WSL can receive either spelling of an absolute tool path.
function toolPath(path: string) {
    return /^[a-z]:[\\/]/i.test(path) ? path : resolve(path);
}

const usage = `Usage: staff-device-server [options]

  --host IPv4          Device and Web admin IP (DEVICE_HOST, default 127.0.0.1).
                       0.0.0.0 opens BOTH services on ALL IPv4 interfaces.
  --port PORT          Client TCP port (DEVICE_PORT, default 9528)
  --web-port PORT      HTTP admin port (WEB_PORT, default 9527)
  --adb-port PORT      Host ADB server (ANDROID_ADB_SERVER_PORT, default 5037)
  --home DIR           Configuration directory (STAFF_DEVICE_HOME, ~/.staff-device)
  --adb-path FILE      Host adb executable (ADB_PATH). In WSL, choose adb or Windows adb.exe.
  --fastboot-path FILE Host fastboot executable (FASTBOOT_PATH)
  --scrcpy-server-path FILE  Android server file (SCRCPY_SERVER_PATH)
  --usbip              Enable experimental Linux USB interface handoff (Python 3, libusb ADB)
  --gnome-automount-guard  Require GNOME session protection for USB handoffs (--usbip)
  --list-interfaces    List local IPv4 addresses and exit
  -h, --help           Show this help
  -v, --version        Show version

CLI flags override environment, saved settings and defaults, in that order.
Example (Windows or Linux): staff-device-server --host 192.168.1.100 --port 9528
Choose an address from --list-interfaces. If a port is in use, choose a free one.
Unencrypted: use only on a trusted isolated network. The initial password is in <home>/admin-password.txt.
Copy a Client command into your container startup script and approve the request in the console.`;

export function serverOptions() {
    try {
        const { values } = parseArgs({
            options: {
                host: { type: "string" },
                port: { type: "string" },
                "web-port": { type: "string" },
                "adb-port": { type: "string" },
                home: { type: "string" },
                "adb-path": { type: "string" },
                "fastboot-path": { type: "string" },
                "scrcpy-server-path": { type: "string" },
                usbip: { type: "boolean" },
                "gnome-automount-guard": { type: "boolean" },
                "list-interfaces": { type: "boolean" },
                help: { type: "boolean", short: "h" },
                version: { type: "boolean", short: "v" },
            },
        });
        if (values.help || values.version) {
            console.log(values.help ? usage : pkg.version);
            process.exit(0);
        }
        if (Object.values(values).includes("")) throw Error("Empty argument");
        const home = resolve(
            values.home ?? (process.env.STAFF_DEVICE_HOME || resolve(homedir(), ".staff-device")),
        );
        // Use the same override path as saved tool discovery and Web field locking.
        if (values.host !== undefined) process.env.DEVICE_HOST = values.host;
        if (values.port !== undefined) process.env.DEVICE_PORT = values.port;
        if (values["web-port"] !== undefined) process.env.WEB_PORT = values["web-port"];
        if (values["adb-port"] !== undefined)
            process.env.ANDROID_ADB_SERVER_PORT = values["adb-port"];
        if (values["adb-path"]) process.env.ADB_PATH = toolPath(values["adb-path"]);
        if (values["fastboot-path"]) process.env.FASTBOOT_PATH = toolPath(values["fastboot-path"]);
        if (values["scrcpy-server-path"])
            process.env.SCRCPY_SERVER_PATH = toolPath(values["scrcpy-server-path"]);
        if (process.env.DEVICE_HOST === "localhost") process.env.DEVICE_HOST = "127.0.0.1";
        if (process.env.DEVICE_HOST && !isIPv4(process.env.DEVICE_HOST))
            throw Error("Expected an IPv4 address for --host; use --list-interfaces");
        const web = portNumber(process.env.WEB_PORT, 9527);
        const adbPort = portNumber(process.env.ANDROID_ADB_SERVER_PORT, 5037);
        if (web === adbPort) throw Error("--web-port and --adb-port must differ");
        if (process.env.DEVICE_PORT !== undefined) portNumber(process.env.DEVICE_PORT, 9528);
        const automountGuard = !!values["gnome-automount-guard"];
        if (
            automountGuard &&
            (!values.usbip || process.platform !== "linux" || process.env.WSL_DISTRO_NAME)
        )
            throw Error("--gnome-automount-guard requires --usbip on native Linux");
        return {
            automountGuard,
            home,
            web,
            adbPort,
            usbip: !!values.usbip,
            listInterfaces: !!values["list-interfaces"],
        };
    } catch (error) {
        const message = (error as Error).message;
        console.error(`staff-device-server: ${message}. Use --help for usage.`);
        process.exit(1);
    }
}
