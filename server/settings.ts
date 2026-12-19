import { access, constants, readFile, stat, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fingerprint } from "../shared/wire.js";

// Keep the discovery version in sync with the scrcpy protocol used by mirror.ts.
const serverFile = "scrcpy-server-v3.3.3";
const serverDigest = "7e70323ba7f259649dd4acce97ac4fefbae8102b2c6d91e2e7be613fd5354be0";
const windows = process.platform === "win32";
const paths = (process.env.PATH || "").split(delimiter).filter(isAbsolute);

interface Settings {
    adb: string;
    fastboot: string | false;
    scrcpy: string | false;
    deviceHost: string;
}

async function settings(path: string): Promise<Settings> {
    const defaults: Settings = { adb: "", fastboot: "", scrcpy: "", deviceHost: "127.0.0.1" };
    try {
        await writeFile(path, JSON.stringify(defaults, null, 2) + "\n", {
            flag: "wx",
            mode: 0o600,
        });
        return defaults;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const config: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config))
        throw Error(`配置应为 JSON 对象: ${path}`);
    for (const [key, value] of Object.entries(config)) {
        if (
            !Object.hasOwn(defaults, key) ||
            (typeof value !== "string" &&
                !(value === false && (key === "fastboot" || key === "scrcpy")))
        ) {
            throw Error(`请检查 ${path} 中的 ${key}`);
        }
    }
    const result = { ...defaults, ...config };
    if (!isIPv4(result.deviceHost) || result.deviceHost === "0.0.0.0")
        throw Error(`请在 ${path} 中指定具体的本机 IPv4`);
    return result;
}

async function executable(name: string, override: string | false, adjacent?: string) {
    if (override === false) return;
    const dirs = new Set(paths);
    if (adjacent) dirs.add(dirname(adjacent));
    for (const sdk of [
        process.env.ANDROID_HOME,
        process.env.ANDROID_SDK_ROOT,
        windows
            ? join(
                  process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
                  "Android",
                  "Sdk",
              )
            : join(homedir(), "Android", "Sdk"),
    ]) {
        if (sdk && isAbsolute(sdk)) dirs.add(join(sdk, "platform-tools"));
    }
    const file = override || name;
    const binary = windows && !file.toLowerCase().endsWith(".exe") ? `${file}.exe` : file;
    const candidates =
        basename(binary) !== binary
            ? [resolve(binary)]
            : Array.from(dirs, dir => join(dir, binary));
    for (const candidate of candidates) {
        try {
            if (!(await stat(candidate)).isFile()) continue;
            await access(candidate, constants.X_OK);
            return candidate;
        } catch {
            /* Not installed here. */
        }
    }
    if (override) console.warn(`${name} 指定路径不可用: ${override}`);
}

async function scrcpyServer(home: string, override: string | false) {
    if (override === false) return;
    const candidates = override
        ? [resolve(override)]
        : [
              join(home, serverFile),
              resolve("tools", serverFile),
              ...paths.map(dir => join(dir, "scrcpy-server")),
              ...(!windows
                  ? ["/usr/local/share/scrcpy/scrcpy-server", "/usr/share/scrcpy/scrcpy-server"]
                  : []),
          ];
    for (const path of candidates) {
        try {
            const file = await stat(path);
            if (!file.isFile() || !file.size || file.size > 2 * 1024 * 1024) continue;
            const jar = await readFile(path);
            // Never push an arbitrary file found in PATH onto a phone.
            if (fingerprint(jar) === serverDigest) return { path, jar };
            console.warn(`跳过与官方 ${serverFile} 不符的文件: ${path}`);
        } catch {
            /* Optional component. */
        }
    }
}

export async function loadSettings(home: string) {
    const path = join(home, "settings.json");
    console.log(`本机设置: ${path}`);
    const config = await settings(path);
    const adb = await executable("adb", process.env.ADB_PATH || config.adb);
    const fastboot = await executable(
        "fastboot",
        process.env.FASTBOOT_PATH || config.fastboot,
        adb,
    );
    const scrcpy = await scrcpyServer(home, process.env.SCRCPY_SERVER_PATH || config.scrcpy);
    console.log(`ADB: ${adb ?? "未找到，请安装 Platform Tools 或在本机设置中指定 adb 路径"}`);
    console.log(`Fastboot: ${fastboot ?? "未启用"}`);
    console.log(`投屏: ${scrcpy?.path ?? "未启用（可选）"}`);
    return {
        adb,
        fastboot,
        scrcpy: scrcpy?.jar,
        host: process.env.DEVICE_HOST || config.deviceHost,
    };
}
