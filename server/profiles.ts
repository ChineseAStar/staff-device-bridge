import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Devices } from "./devices.js";

type Profile = { alias: string; note: string };

// Names are attached to verified hardware, never to a USB port or a reusable IP address.
export class Profiles {
    private readonly path: string;
    private profiles: Map<string, Profile>;
    constructor(
        private devices: Devices,
        home: string,
    ) {
        this.path = join(home, "profiles.json");
        try {
            this.profiles = new Map(Object.entries(JSON.parse(readFileSync(this.path, "utf8"))));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            this.profiles = new Map();
        }
    }
    get(id: string) {
        const serial = this.devices.entries.get(id)?.hardware;
        return serial ? this.profiles.get(serial) : undefined;
    }
    save(id: string, alias: string, note: string) {
        const entry = this.devices.entries.get(id);
        if (!entry?.hardware || entry.state === "conflict" || entry.state === "changed")
            throw Error("请先确认设备身份");
        if (
            typeof alias !== "string" ||
            typeof note !== "string" ||
            alias.length > 40 ||
            note.length > 200
        )
            throw Error("名称最多 40 字，备注最多 200 字");
        const next = new Map(this.profiles);
        if (!alias.trim() && !note.trim()) next.delete(entry.hardware);
        else next.set(entry.hardware, { alias: alias.trim(), note: note.trim() });
        const temp = `${this.path}.${randomUUID()}.tmp`;
        try {
            writeFileSync(temp, JSON.stringify(Object.fromEntries(next), null, 2) + "\n", {
                mode: 0o600,
                flag: "wx",
            });
            renameSync(temp, this.path);
        } catch {
            throw Error("无法保存设备名称和备注，请检查配置目录的写入权限");
        }
        this.profiles = next;
    }
}
