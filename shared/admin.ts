import type { ToolConfig, ToolsView } from "./tools.js";

export interface DeviceView {
    id: string;
    serial: string;
    model: string;
    remote: boolean;
    state: "device" | "fastboot" | "offline" | "unauthorized" | "checking" | "conflict" | "changed";
    paused: boolean;
    android?: string;
    battery?: number;
    controlled?: boolean;
    alias?: string;
    note?: string;
}
export interface ClientView {
    id: string;
    name: string;
    address: string;
    online: boolean;
    devices: string[];
    fastboot: string[];
}
export interface Activity {
    time: number;
    device: string;
    message: string;
}
export interface Dashboard {
    pin: string;
    endpoint: string;
    mirror: boolean;
    adbOnline: boolean;
    fastbootEnabled: boolean;
    tools: ToolsView;
    devices: DeviceView[];
    clients: ClientView[];
    activity: Activity[];
    limited?: boolean;
}
export type Action =
    | { op: "assign"; client: string; devices: string[]; fastboot?: string[] }
    | { op: "revoke"; client: string }
    | { op: "pause"; device: string; paused: boolean }
    | { op: "profile"; device: string; alias: string; note: string }
    | { op: "configure"; config: ToolConfig }
    | { op: "add"; address: string }
    | { op: "forget"; device: string };

export const labels: Record<DeviceView["state"], string> = {
    device: "在线",
    fastboot: "Fastboot",
    offline: "离线",
    unauthorized: "等待手机授权",
    checking: "核验中",
    conflict: "序列号冲突",
    changed: "身份不符",
};
