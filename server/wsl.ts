import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, stat } from "node:fs/promises";
import { release } from "node:os";
import { join, win32 } from "node:path";
import { promisify } from "node:util";
import { toolSide, type AdbSource, type AdbSide, type AdbSources } from "../shared/tools.js";
import { readSettings } from "./settings.js";

const run = promisify(execFile);
const isWsl =
    process.platform === "linux" && /microsoft/i.test(release()) && !!process.env.WSL_DISTRO_NAME;
const probe = join(import.meta.dirname, "assets", "adb-probe.js");
const overrides = [
    "DEVICE_HOST",
    "DEVICE_PORT",
    "WEB_PORT",
    "ANDROID_ADB_SERVER_PORT",
    "ADB_PATH",
    "FASTBOOT_PATH",
    "SCRCPY_SERVER_PATH",
];

interface Handoff {
    distro: string;
    linuxNode: string;
    linuxProbe: string;
    sources: AdbSources;
    env: Record<string, string | undefined>;
}

// WSLENV carries only startup options, not credentials or the entire Linux environment.
const handoff: Handoff | undefined =
    process.platform === "win32" && process.env.STAFF_DEVICE_WSL
        ? JSON.parse(process.env.STAFF_DEVICE_WSL)
        : undefined;
if (handoff) {
    delete process.env.STAFF_DEVICE_WSL;
    for (const key of overrides) {
        const value = handoff.env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    // WSL signal delivery across the interop boundary is not guaranteed. Losing
    // the parent's private pipe must also stop the Windows listener.
    process.stdin.once("end", () => process.exit(0));
    process.stdin.resume();
}

async function winPath(path: string) {
    if (!path.startsWith("/")) return path;
    return (await run("wslpath", ["-w", path], { timeout: 3000 })).stdout.trimEnd();
}

const wslExe = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "wsl.exe");

// Preserve the original settings on disk. Only translate paths for the runtime
// reading the file; scrcpy-server is portable, the platform tools are not.
export async function localPath(path: string) {
    if (handoff && path.startsWith("/")) {
        const args = ["-d", handoff.distro, "--exec", "wslpath", "-w", path];
        return (await run(wslExe, args, { timeout: 3000, windowsHide: true })).stdout.trimEnd();
    }
    if (isWsl && /^[a-z]:[\\/]/i.test(path))
        return (await run("wslpath", ["-u", path], { timeout: 3000 })).stdout.trimEnd();
    return path;
}

async function inspect(side: AdbSide, port: number): Promise<AdbSource> {
    try {
        const args = [probe, String(port)];
        let node = process.execPath;
        if (side === "windows" && isWsl) {
            node = "node.exe";
            args[0] = await winPath(probe);
        } else if (side === "wsl" && handoff) {
            node = wslExe;
            args.splice(
                0,
                1,
                "-d",
                handoff.distro,
                "--exec",
                handoff.linuxNode,
                handoff.linuxProbe,
            );
            if (handoff.sources.wsl.path) args.push(handoff.sources.wsl.path);
        }
        const { stdout } = await run(node, args, {
            timeout: 7000,
            windowsHide: true,
            maxBuffer: 16384,
        });
        const result: AdbSource = JSON.parse(stdout);
        if (
            typeof result?.path !== "string" ||
            typeof result.version !== "string" ||
            (result.online !== null && !Number.isSafeInteger(result.online))
        )
            throw Error("无效的 ADB 检测结果");
        return result;
    } catch {
        return { path: "", version: "", online: null, unavailable: true };
    }
}

export async function detectSources(port: number): Promise<AdbSources> {
    const [wsl, windows] = await Promise.all([inspect("wsl", port), inspect("windows", port)]);
    return { wsl, windows, active: handoff ? "windows" : "wsl" };
}

function selectSide(sources: AdbSources, path: string): AdbSide {
    if (path) return toolSide(path);
    const { windows, wsl } = sources;
    // Do not unexpectedly switch an existing WSL fleet when both sides have devices.
    return windows.path && (!wsl.path || (windows.online && !wsl.online)) ? "windows" : "wsl";
}

export async function prepareWsl(home: string, port: number, listInterfaces: boolean) {
    if (handoff) return handoff.sources;
    if (!isWsl) return;
    const saved = await readSettings(join(home, "settings.json")).catch(
        (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
        },
    );
    const sources = await detectSources(port);
    const choice = process.env.ADB_PATH || saved?.config.adb || "";
    sources.active = selectSide(sources, choice);
    for (const side of ["wsl", "windows"] as const) {
        const info = sources[side];
        if (!listInterfaces)
            console.log(
                `${side === "wsl" ? "WSL" : "Windows"} ADB: ${info.path || "未检测到"} ${info.version} · ${info.online === null ? "未连接服务" : `在线 ${info.online}`} ${side === sources.active ? "[使用中]" : ""}`,
            );
    }
    if (sources.active !== "windows") {
        if (process.env.SCRCPY_SERVER_PATH)
            process.env.SCRCPY_SERVER_PATH = await localPath(process.env.SCRCPY_SERVER_PATH);
        return sources;
    }
    if (sources.windows.unavailable)
        throw Error(
            "无法运行 Windows Node.js，请检查 node.exe 和 WSL 互操作，或用 --adb-path 指定 WSL 的 adb",
        );
    // Native Windows Node runs this very same bundle. Track-devices, transport-id,
    // shell, scrcpy, CLI commands and the LAN listeners all stay on the same host.
    if (!listInterfaces) {
        // Files created by Windows over the WSL UNC path do not honor POSIX
        // file modes. Keep the entire Linux settings directory private instead.
        await mkdir(home, { recursive: true, mode: 0o700 });
        if ((await stat(home)).mode & 0o077)
            throw Error(
                "Windows ADB 模式需要仅当前账号可访问的 WSL 设置目录，请检查 --home 权限（0700）",
            );
        console.log(`WSL 设置目录: ${home}`);
    }
    const env = Object.fromEntries(overrides.map(name => [name, process.env[name]]));
    for (const name of ["ADB_PATH", "FASTBOOT_PATH", "SCRCPY_SERVER_PATH"]) {
        if (env[name]) env[name] = await winPath(env[name]);
    }
    const data: Handoff = {
        distro: process.env.WSL_DISTRO_NAME!,
        linuxNode: process.execPath,
        linuxProbe: probe,
        sources,
        env,
    };
    const args = [await winPath(import.meta.filename), "--home", await winPath(home)];
    if (listInterfaces) args.push("--list-interfaces");
    const child = spawn("node.exe", args, {
        env: {
            ...process.env,
            WSLENV: ["STAFF_DEVICE_WSL/w", process.env.WSLENV].filter(Boolean).join(":"),
            STAFF_DEVICE_WSL: JSON.stringify(data),
        },
        stdio: ["pipe", "inherit", "inherit"],
        windowsHide: true,
    });
    child.stdin.on("error", () => {});
    const stop = () => child.stdin.end();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const [code, signal] = await once(child, "close");
    process.exit(code ?? (signal ? 1 : 0));
}
