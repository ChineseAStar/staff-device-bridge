export type Readiness = "waiting" | "booting" | "package" | "locked" | "unconfirmed" | "ready";
export type Check = { name: string; state: "pass" | "fail" | "unknown"; detail: string };
export type Report = { time: number; checks: Check[] };

export const readinessLabels: Record<Readiness, string> = {
    waiting: "等待 Shell 响应",
    booting: "系统启动中",
    package: "等待包管理器",
    locked: "等待当前用户首次解锁",
    unconfirmed: "解锁状态未确认",
    ready: "已就绪",
};

// Container observations are advisory, never a source of identity or permissions.
export const usbStatusLabels = {
    ...readinessLabels,
    unauthorized: "请在手机上允许容器 USB 调试",
    offline: "容器 ADB 尚未识别设备",
    unavailable: "容器 ADB 不可用",
    mounted: "容器 USB 已挂载",
};
export type UsbStatus = keyof typeof usbStatusLabels;
