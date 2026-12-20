import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
    access,
    constants,
    readFile,
    realpath,
    rename,
    stat,
    unlink,
    writeFile,
} from "node:fs/promises";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ToolConfig, ToolName, ToolsView } from "../shared/tools.js";
import { fingerprint } from "../shared/wire.js";
import scrcpyRelease from "./scrcpy.json" with { type: "json" };

const { version: serverVersion, sha256: serverDigest } = scrcpyRelease;
const serverFile = `scrcpy-server-v${serverVersion}`;
const windows = process.platform === "win32";
const paths = (process.env.PATH || "").split(delimiter).filter(isAbsolute);
const run = promisify(execFile);
const defaults = { adb: "", fastboot: "", scrcpy: "", deviceHost: "127.0.0.1" };
const names: ToolName[] = ["adb", "fastboot", "scrcpy"];

export interface ToolSettings {
    readonly view: ToolsView;
    readonly scrcpy: Buffer | undefined;
    save(config: unknown): Promise<void>;
    detect(): Promise<ToolsView>;
}

function toolConfig(input: unknown): ToolConfig {
    if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).length !== names.length ||
        !names.every(name => Object.hasOwn(input, name))
    )
        throw Error("请提供 adb、fastboot 和 scrcpy 设置");
    const { adb, fastboot, scrcpy } = input as Record<string, unknown>;
    if (
        typeof adb !== "string" ||
        (typeof fastboot !== "string" && fastboot !== false) ||
        (typeof scrcpy !== "string" && scrcpy !== false)
    )
        throw Error("工具路径应为字符串，仅 fastboot 和 scrcpy 可禁用");
    return { adb, fastboot, scrcpy };
}

async function readSettings(path: string) {
    const data: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data))
        throw Error(`配置应为 JSON 对象: ${path}`);
    const { deviceHost, ...config } = { ...defaults, ...data };
    if (typeof deviceHost !== "string" || !isIPv4(deviceHost) || deviceHost === "0.0.0.0")
        throw Error(`请在 ${path} 中指定具体的本机 IPv4`);
    return { deviceHost, config: toolConfig(config) };
}

async function saveSettings(path: string, config: ToolConfig, deviceHost: string) {
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
        await writeFile(temp, JSON.stringify({ ...config, deviceHost }, null, 2) + "\n", {
            flag: "wx",
            mode: 0o600,
            flush: true,
        });
        await rename(temp, path);
    } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
    }
}

async function executable(
    name: "adb" | "fastboot",
    value: string | false,
    env?: string,
    adjacent?: string,
) {
    const override = env || value;
    if (override === false || (!env && override && !isAbsolute(override))) return "";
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
    const explicit = isAbsolute(binary) ? binary : resolve(binary);
    const candidates =
        basename(binary) === binary ? Array.from(dirs, dir => join(dir, binary)) : [explicit];
    const matches = (path: string) =>
        windows ? basename(path).toLowerCase() === `${name}.exe` : basename(path) === name;
    for (const candidate of candidates) {
        try {
            // Only startup environment overrides may name a custom wrapper. Check symlink targets too.
            if (!env && (!matches(candidate) || !matches(await realpath(candidate)))) continue;
            if (!(await stat(candidate)).isFile()) continue;
            await access(candidate, constants.X_OK);
            return candidate;
        } catch {
            /* Not installed here. */
        }
    }
    return "";
}

async function scrcpyServer(home: string, value: string | false, env?: string) {
    const override = env ? resolve(env) : value;
    if (override === false || (override && !isAbsolute(override))) return;
    const candidates = override
        ? [override]
        : [
              resolve(import.meta.dirname, "assets", serverFile),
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

async function version(path: string, arg: string) {
    if (!path) return "";
    try {
        const { stdout, stderr } = await run(path, [arg], {
            timeout: 3000,
            windowsHide: true,
            maxBuffer: 16384,
        });
        const text = `${stdout}\n${stderr}`;
        // ADB reports both the protocol and the Platform Tools build number.
        return (
            /^Version[ \t]+(\S+)/im.exec(text)?.[1] ??
            /\bversion[ \t]+(\S+)/i.exec(text)?.[1] ??
            /^(?:adb |fastboot )?(\d+\.\d+\S*)$/im.exec(text)?.[1] ??
            ""
        );
    } catch {
        return "";
    }
}

async function readVersions({ adb, fastboot }: ToolsView["resolved"]) {
    [adb.version, fastboot.version] = await Promise.all([
        version(adb.path, "version"),
        version(fastboot.path, "--version"),
    ]);
}

export async function loadSettings(home: string, apply: (resolved: ToolsView["resolved"]) => void) {
    const path = join(home, "settings.json");
    console.log(`本机设置: ${path}`);
    try {
        await writeFile(path, JSON.stringify(defaults, null, 2) + "\n", {
            flag: "wx",
            mode: 0o600,
        });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // main pins ADB_PATH for shared/adb after each detection. Only the original env is an override.
    const env = {
        adb: process.env.ADB_PATH,
        fastboot: process.env.FASTBOOT_PATH,
        scrcpy: process.env.SCRCPY_SERVER_PATH,
    };
    async function resolveTools(next?: ToolConfig) {
        const saved = await readSettings(path);
        const config = next ?? saved.config;
        for (const name of names) {
            if (env[name] && config[name] !== saved.config[name])
                throw Error(`${name} 已由环境变量指定`);
        }
        const adb = await executable("adb", config.adb, env.adb);
        const fastboot = await executable("fastboot", config.fastboot, env.fastboot, adb);
        const scrcpy = await scrcpyServer(home, config.scrcpy, env.scrcpy);
        const resolved = {
            adb: { path: adb, version: "", locked: !!env.adb },
            fastboot: { path: fastboot, version: "", locked: !!env.fastboot },
            scrcpy: {
                path: scrcpy?.path ?? "",
                version: scrcpy ? serverVersion : "",
                locked: !!env.scrcpy,
            },
        };
        if (next) {
            for (const name of names) {
                if (!env[name] && next[name] && !resolved[name].path) {
                    if (name === "scrcpy") throw Error(`请指定官方 ${serverFile} 的完整路径`);
                    throw Error(`请指定可执行文件 ${name}${windows ? ".exe" : ""} 的绝对路径`);
                }
            }
            await saveSettings(path, next, saved.deviceHost);
        }
        return { view: { config, resolved }, jar: scrcpy?.jar, host: saved.deviceHost };
    }
    let current = await resolveTools();
    const { resolved } = current.view;
    await readVersions(resolved);
    apply(resolved);
    console.log(
        `ADB: ${resolved.adb.path || "未找到，请安装 Platform Tools 或在本机设置中指定 adb 路径"}`,
    );
    console.log(`Fastboot: ${resolved.fastboot.path || "未启用"}`);
    console.log(`投屏: ${resolved.scrcpy.path || "未启用（可选）"}`);

    // Serialize detection and saving, including the application of each result.
    let pending = Promise.resolve();
    function update(next?: ToolConfig) {
        const result = pending.then(async () => {
            const found = await resolveTools(next);
            // Only run committed paths. Revoke disabled tools before waiting for version probes.
            if (next) {
                current = found;
                apply(found.view.resolved);
            }
            await readVersions(found.view.resolved);
            return found.view;
        });
        pending = result.then(
            () => {},
            () => {},
        );
        return result;
    }
    const tools: ToolSettings = {
        get view() {
            return current.view;
        },
        get scrcpy() {
            return current.jar;
        },
        async save(input) {
            await update(toolConfig(input));
        },
        detect: () => update(),
    };
    return { tools, host: process.env.DEVICE_HOST || current.host };
}
