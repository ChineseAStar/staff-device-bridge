// Run with the native Node on each side of WSL. Only query an existing daemon:
// `adb devices` would start (and can replace) a daemon just to count phones.
import { createConnection } from "node:net";
import { portNumber } from "../shared/adb.js";
import { executable, version } from "./settings.js";

async function onlineCount(port: number) {
    const socket = createConnection({ host: "127.0.0.1", port, signal: AbortSignal.timeout(1500) });
    try {
        socket.write("000ehost:devices-l");
        let data = Buffer.alloc(0);
        for await (const chunk of socket) {
            data = Buffer.concat([data, chunk]);
            if (data.length < 8) continue;
            const header = data.toString("latin1", 0, 8);
            if (!/^OKAY[0-9a-f]{4}$/i.test(header)) return null;
            const end = 8 + parseInt(header.slice(4), 16);
            if (data.length >= end)
                return data
                    .toString("utf8", 8, end)
                    .split("\n")
                    .filter(line => /^\S+\s+device(?:\s|$)/.test(line)).length;
        }
    } catch {
        // A stopped ADB server is different from a running server with no devices.
    } finally {
        socket.destroy();
    }
    return null;
}

if (Number(process.versions.node.split(".")[0]) < 24) process.exit(1);
// `wsl.exe --exec` does not load the login shell's PATH. Prefer the executable
// previously discovered by the launcher before searching the child environment.
const path =
    (process.argv[3] && (await executable("adb", process.argv[3]))) ||
    (await executable("adb", ""));
const [build, online] = await Promise.all([
    version(path, "version"),
    onlineCount(portNumber(process.argv[2], 5037)),
]);
console.log(JSON.stringify({ path, version: build, online }));
