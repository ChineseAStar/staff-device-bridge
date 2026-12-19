export type ToolConfig = {
    adb: string;
    fastboot: string | false;
    scrcpy: string | false;
};
export type ToolName = keyof ToolConfig;

export interface ToolsView {
    config: ToolConfig;
    resolved: Record<ToolName, { path: string; version: string; locked: boolean }>;
}
