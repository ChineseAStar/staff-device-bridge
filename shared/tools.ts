export type ToolConfig = {
    adb: string;
    fastboot: string | false;
    scrcpy: string | false;
};
export type ToolName = keyof ToolConfig;

export type AdbSide = "wsl" | "windows";
export function toolSide(path: string): AdbSide {
    return /^[a-z]:[\\/]/i.test(path) || /\.exe$/i.test(path) ? "windows" : "wsl";
}
export type AdbSource = {
    path: string;
    version: string;
    online: number | null;
    unavailable?: boolean;
};
export type AdbSources = Record<AdbSide, AdbSource> & { active: AdbSide };
export interface ToolsView {
    sources?: AdbSources;
    config: ToolConfig;
    resolved: Record<ToolName, { path: string; version: string; locked: boolean }>;
}
