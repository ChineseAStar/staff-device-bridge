import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { resolve } from "node:path";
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

// Only explicit registrations belong here. A null hardware value means that the
// address has never passed identification, not a wildcard for a previous grant.
export class Remotes {
    private readonly path: string;
    private records = new Map<string, string | null>();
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
                Object.keys(row).length !== 2 ||
                typeof row.address !== "string" ||
                normalize(row.address) !== row.address ||
                this.records.has(row.address) ||
                (row.hardware !== null && !validSerial(row.hardware))
            )
                throw Error("远程 ADB 登记无效或地址重复");
            this.records.set(row.address, row.hardware);
        }
    }
    entries() {
        return this.records.entries();
    }
    add(input: string) {
        const address = normalize(input);
        if (this.records.has(address)) throw Error("设备已登记");
        this.save(new Map(this.records).set(address, null));
        return address;
    }
    confirm(address: string, hardware: string) {
        if (this.records.get(address) !== null) throw Error("远程 ADB 登记已变更");
        this.save(new Map(this.records).set(address, hardware));
    }
    forget(address: string) {
        const next = new Map(this.records);
        next.delete(address);
        this.save(next);
    }
    private save(next: Map<string, string | null>) {
        const data = Array.from(next, ([address, hardware]) => ({ address, hardware }));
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
