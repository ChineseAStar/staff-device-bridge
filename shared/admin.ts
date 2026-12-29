import type { Readiness, Report, UsbStatus } from "./checks.js";
import type { ToolConfig, ToolsView } from "./tools.js";

export interface ModeSerials {
    bootloader: string;
    fastbootd: string;
}
export interface Extensions {
    adb: string[];
    // Kept empty for compatibility. Fastboot is granted separately.
    fastboot: string[];
}

export type ConnectionPolicy = { keepAlive: boolean; interval: number; autoReconnect: boolean };
export type ConnectionInfo = ConnectionPolicy & {
    lastContact?: number;
    latency?: number;
    onlineSince?: number;
    reconnects: number;
    failed?: boolean;
};
export type ScreenState = {
    awake?: boolean;
    locked?: boolean;
    powered?: boolean;
    staying?: boolean;
    managed?: boolean;
    timeoutMs?: number | null;
    timeoutManaged?: boolean;
    // Transient revisions, one per setting. Restore only the confirmed backup.
    stayBackup?: string;
    timeoutBackup?: string;
    batch?: string;
};
export const usbReturnLabels = {
    pending: "正在归还，等待本机 ADB Shell",
    acknowledged: "接回请求已确认，但本机 ADB 仍为 detached，USB 接口已被占用",
    busy: "归还时 ADB 仍为 detached，USB 接口已被占用",
    interrupted: "物理 USB 写入未确认，已停止自动接回 ADB，请检查该设备的 USB 连接",
    storage: "USB 交接记录创建或清理失败，请检查配置目录和写入权限",
    detached: "归还时 USB 接口空闲，但本机 ADB 仍为 detached",
    unconfirmed: "本机 ADB 归还未确认，请检查该设备的 USB 连接和授权",
};
export interface DeviceView {
    usbBusy?: boolean;
    // Identifies one ready USB ADB session and device generation, not a credential.
    usbWeb?: string;
    // Ephemeral host ADB web route, independent of the stable device ID.
    hostWeb?: string;
    usbReturn?: keyof typeof usbReturnLabels;
    detachedSibling?: boolean;
    screen?: ScreenState;
    connection?: ConnectionInfo;
    id: string;
    serial: string;
    model: string;
    remote: boolean;
    usbMode?: "adb" | "fastboot";
    usbStatus?: UsbStatus;
    state:
        | "device"
        | "usb"
        | "fastboot"
        | "offline"
        | "detached"
        | "unauthorized"
        | "checking"
        | "conflict"
        | "changed";
    paused: boolean;
    modes?: ModeSerials;
    bootSerial?: string;
    readiness?: Readiness;
    report?: Report;
    android?: string;
    battery?: number;
    controlled?: boolean;
    allocated?: boolean;
    occupants: string[];
    exclusive?: string;
    alias?: string;
    note?: string;
}
export interface Grant {
    devices: string[];
    fastboot: string[];
}
export interface GrantSnapshot extends Grant {
    revision: string;
}
export interface GroupView extends GrantSnapshot {
    name: string;
}
export interface ClientView extends GrantSnapshot {
    // Temporary permissions belong to a live lease, not the saved assignment.
    leaseRevision?: string;
    usb?: boolean;
    usbDevices?: string[];
    group?: string;
    persistent: boolean;
    approved: boolean;
    saved?: boolean;
    id: string;
    name: string;
    address: string;
    online: boolean;
    extensions: Record<string, Extensions>;
}
export interface Activity {
    time: number;
    device: string;
    message: string;
}
export type Listener = { host: string; port: number };
export type NetworkSettings = Listener & {
    hosts: string[];
    hostLocked: boolean;
    portLocked: boolean;
};
export type Pairing = {
    id: string;
    device: string;
    control: boolean;
    expires: number;
    address?: string;
};
export type MobileAccess = {
    origin: string;
    pairs: Pairing[];
    invite?: string;
};
export type MobileView = {
    hostWeb?: string;
    device: string;
    name: string;
    online: boolean;
    control: boolean;
    controlled: boolean;
};
export const rememberDays = 90;
export type WebEntry = "local" | "remote" | "mobile";
export type Management = {
    local: boolean;
    enabled: boolean;
    sites: string[];
    error?: string;
};
export interface Dashboard {
    management: Management;
    network: NetworkSettings;
    mobile?: MobileAccess;
    endpoint: string;
    mirror: boolean;
    adbOnline: boolean;
    fastbootEnabled: boolean;
    usbEnabled: boolean;
    tools: ToolsView;
    devices: DeviceView[];
    clients: ClientView[];
    groups: GroupView[];
    activity: Activity[];
    limited?: boolean;
}
export type ScreenChange =
    { action: "stay" | "restore" } | { action: "timeout"; timeoutMs: number | null };
export type Action =
    | { op: "createGroup"; group: string; devices: string[]; fastboot: string[] }
    | ({
          op: "screen";
          backup?: string;
          batch?: string;
          device: string;
          usbWeb?: string;
          hostWeb?: string;
      } & ScreenChange)
    | { op: "management"; password: string; currentPassword: string }
    | { op: "connection"; devices: string[]; policy: Partial<ConnectionPolicy> }
    | { op: "ping"; device: string }
    | { op: "network"; listener: Listener }
    | { op: "mobile"; listener: Listener | null }
    | { op: "invite"; device: string; control: boolean }
    | { op: "unpair"; id: string }
    | {
          op: "join";
          client: string;
          group: string;
          revision: string | null;
          devices?: string[];
          fastboot?: string[];
      }
    | { op: "group"; group: string; revision: string; devices: string[]; fastboot: string[] }
    | { op: "deleteGroup"; group: string; revision: string }
    | { op: "exclusive"; device: string; client: string | null; leaseRevision: string }
    | {
          op: "assign";
          revision: string;
          usb?: boolean;
          usbDevices?: string[];
          client: string;
          devices: string[];
          fastboot?: string[];
      }
    | { op: "revoke"; client: string }
    | { op: "pause"; device: string; paused: boolean }
    | { op: "profile"; device: string; alias: string; note: string }
    | { op: "identity"; device: string; serial: string; modes: ModeSerials | null }
    | { op: "check"; device: string }
    | { op: "extensions"; device: string; client: string; leaseRevision: string; rules: Extensions }
    | { op: "configure"; config: ToolConfig }
    | { op: "add"; address: string }
    | { op: "forget"; device: string };

export const labels: Record<DeviceView["state"], string> = {
    device: "在线",
    usb: "USB 独占中",
    fastboot: "Fastboot",
    offline: "离线",
    detached: "本机 ADB 已分离（detached）",
    unauthorized: "等待手机授权",
    checking: "核验中",
    conflict: "序列号冲突",
    changed: "身份不符",
};
