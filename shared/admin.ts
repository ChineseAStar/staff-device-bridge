export interface DeviceView {
    id: string;
    serial: string;
    model: string;
    remote: boolean;
    state: "device" | "offline" | "unauthorized" | "checking" | "conflict" | "changed";
    paused: boolean;
}
export interface ClientView {
    id: string;
    name: string;
    address: string;
    online: boolean;
    devices: string[];
}
export interface Dashboard {
    pin: string;
    endpoint: string;
    mirror: boolean;
    adbOnline: boolean;
    devices: DeviceView[];
    clients: ClientView[];
}
export type Action =
    | { op: "assign"; client: string; devices: string[] }
    | { op: "revoke"; client: string }
    | { op: "pause"; device: string; paused: boolean }
    | { op: "add"; address: string }
    | { op: "forget"; device: string };
