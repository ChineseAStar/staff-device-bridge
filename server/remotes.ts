import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { resolve } from "node:path";
import type { ConnectionPolicy } from "../shared/admin.js";
import { validSerial } from "./profiles.js";

function normalize(address: string) {
    const [host, port, ...extra] = address.split(":");
    if (
        extra.length ||
        !isIPv4(host) ||
        host.startsWith("127.") ||
        host === "0.0.0.0" ||
        !/^\d{1,5}$/.test(port) ||
        Number(port) < 1 ||
        Number(port) > 65535
    )
        throw Error("请指定已授权的远程 ADB IPv4:端口");
    return `${host}:${Number(port)}`;
}

const defaults: ConnectionPolicy = { keepAlive: false, interval: 180, autoReconnect: true };
interface Registration {
    hardware: string | null;
    policy?: ConnectionPolicy;
}

function withPolicy(current: ConnectionPolicy, patch: Partial<ConnectionPolicy>) {
    if (
        !patch ||
        typeof patch !== "object" ||
        Array.isArray(patch) ||
        !Object.keys(patch).length ||
        Object.keys(patch).some(k => !Object.hasOwn(defaults, k))
    )
        throw Error("无效的远程连接设置");
    const next = { ...current, ...patch };
    if (
        typeof next.keepAlive !== "boolean" ||
        typeof next.autoReconnect !== "boolean" ||
        !Number.isInteger(next.interval) ||
        next.interval < 30 ||
        next.interval > 86400
    )
        throw Error("请指定保活、自动重连开关和 30 至 86400 秒之间的整数间隔");
    return next;
}

// Only explicit registrations belong here. A null hardware value means that the
// address has never passed identification, not a wildcard for a previous grant.
export class Remotes {
    private readonly path: string;
    private records = new Map<string, Registration>();
    constructor(home: string) {
        this.path = resolve(home, "remotes.json");
        let data: unknown;
        try {
            data = JSON.parse(readFileSync(this.path, "utf8"));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw error;
        }
        if (!Array.isArray(data)) throw Error("远程 ADB 登记格式错误");
        for (const row of data) {
            if (
                !row ||
                typeof row !== "object" ||
                Array.isArray(row) ||
                Object.keys(row).some(k => !["address", "hardware", "policy"].includes(k)) ||
                typeof row.address !== "string" ||
                normalize(row.address) !== row.address ||
                this.records.has(row.address) ||
                (row.hardware !== null && !validSerial(row.hardware))
            )
                throw Error("远程 ADB 登记无效或地址重复");
            this.records.set(row.address, {
                hardware: row.hardware,
                policy: row.policy === undefined ? undefined : withPolicy(defaults, row.policy),
            });
        }
    }
    entries() {
        return this.records.entries();
    }
    policy(address: string) {
        return this.records.get(address)?.policy ?? defaults;
    }
    configure(addresses: string[], patch: Partial<ConnectionPolicy>) {
        const next = new Map(this.records);
        for (const address of addresses) {
            const record = next.get(address);
            if (!record) throw Error("远程地址已移除");
            next.set(address, { ...record, policy: withPolicy(this.policy(address), patch) });
        }
        this.save(next);
    }
    add(input: string) {
        const address = normalize(input);
        if (this.records.has(address)) throw Error("设备已登记");
        this.save(new Map(this.records).set(address, { hardware: null }));
        return address;
    }
    confirm(address: string, hardware: string) {
        const record = this.records.get(address);
        if (record?.hardware !== null) throw Error("远程 ADB 登记已变更");
        this.save(new Map(this.records).set(address, { ...record, hardware }));
    }
    forget(address: string) {
        const next = new Map(this.records);
        next.delete(address);
        this.save(next);
    }
    private save(next: Map<string, Registration>) {
        const data = Array.from(next, ([address, record]) => ({ address, ...record }));
        const temp = `${this.path}.${randomUUID()}.tmp`;
        try {
            writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", {
                flag: "wx",
                mode: 0o600,
                flush: true,
            });
            renameSync(temp, this.path);
        } catch {
            rmSync(temp, { force: true });
            throw Error("无法保存远程 ADB 登记，请检查配置目录的写入权限");
        }
        this.records = next;
    }
}
