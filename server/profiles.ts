import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModeSerials } from "../shared/admin.js";

interface TimeoutBackup {
    user: number;
    original: number | null;
    value: number;
    previous?: number;
}

function androidInt(value: number) {
    return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
}

interface Profile {
    alias: string;
    note: string;
    modes?: ModeSerials;
    stayOriginal?: number | null;
    timeout?: TimeoutBackup;
    id?: string;
}
export function validSerial(value: unknown): value is string {
    return (
        typeof value === "string" &&
        /^[a-zA-Z0-9._-]{1,128}$/.test(value) &&
        !/^(unknown|0+|emulator-.*)$/i.test(value)
    );
}
const deviceId = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;

function validateDetails(alias: string, note: string) {
    if (
        typeof alias !== "string" ||
        typeof note !== "string" ||
        alias.length > 40 ||
        note.length > 200
    )
        throw Error("名称最多 40 字，备注最多 200 字");
}

// Keep old name/note records intact. Only an explicit local registration creates a
// persistent device ID. Neither network addresses nor port numbers are identities.
export class Profiles {
    private readonly path: string;
    private profiles: Map<string, Profile>;
    private owners: Map<string, string>;
    constructor(home: string) {
        this.path = join(home, "profiles.json");
        try {
            const data = JSON.parse(readFileSync(this.path, "utf8"));
            if (!data || typeof data !== "object" || Array.isArray(data))
                throw Error("设备档案格式错误");
            this.profiles = new Map(Object.entries(data));
            for (const [serial, profile] of this.profiles) {
                if (!validSerial(serial) || !profile) throw Error("设备档案格式错误");
                validateDetails(profile.alias, profile.note);
                const value = profile.stayOriginal;
                if (value != null && (!Number.isInteger(value) || value < 0 || value > 999999999))
                    throw Error("充电常亮备份格式错误");
                const backup = profile.timeout;
                if (
                    backup !== undefined &&
                    (!backup ||
                        !androidInt(backup.user) ||
                        backup.user < 0 ||
                        (backup.original !== null && !androidInt(backup.original)) ||
                        !androidInt(backup.value) ||
                        (backup.previous !== undefined && !androidInt(backup.previous)))
                )
                    throw Error("自动休眠备份格式错误");
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            this.profiles = new Map();
        }
        this.owners = this.index(this.profiles);
    }
    private index(profiles: Map<string, Profile>) {
        const owners = new Map<string, string>();
        const ids = new Set<string>();
        for (const [primary, profile] of profiles) {
            if (profile.modes === undefined && profile.id === undefined) continue;
            if (
                !profile.modes ||
                typeof profile.id !== "string" ||
                !deviceId.test(profile.id) ||
                ids.has(profile.id)
            )
                throw Error("设备档案 ID 重复或无效");
            ids.add(profile.id);
            for (const serial of [primary, profile.modes.bootloader, profile.modes.fastbootd]) {
                if (
                    !validSerial(serial) ||
                    (owners.has(serial) && owners.get(serial) !== primary) ||
                    (serial !== primary && profiles.has(serial))
                )
                    throw Error("序列号无效，或已被其他设备档案使用");
                owners.set(serial, primary);
            }
        }
        return owners;
    }
    get(serial: string) {
        return this.profiles.get(serial);
    }
    // A saved USB grant cannot reuse the ID of an offline multi-mode profile.
    acceptsId(serial: string, id: string) {
        if (typeof id !== "string" || !deviceId.test(id)) return false;
        for (const [primary, profile] of this.profiles) {
            if (profile.id === id) return primary === serial;
        }
        return true;
    }
    primary(serial: string) {
        return this.owners.get(serial) ?? serial;
    }
    save(serial: string, alias: string, note: string) {
        validateDetails(alias, note);
        this.write(serial, { ...this.get(serial), alias: alias.trim(), note: note.trim() });
    }
    stay(serial: string, stayOriginal?: number | null) {
        this.write(serial, { alias: "", note: "", ...this.get(serial), stayOriginal });
    }
    timeout(serial: string, timeout?: TimeoutBackup) {
        this.write(serial, { alias: "", note: "", ...this.get(serial), timeout });
    }
    bind(serial: string, id: string, modes: ModeSerials | null) {
        this.write(serial, {
            alias: "",
            note: "",
            ...this.get(serial),
            id: modes ? id : undefined,
            modes: modes ?? undefined,
        });
    }
    private write(serial: string, profile: Profile) {
        const next = new Map(this.profiles);
        if (
            profile.modes ||
            profile.alias ||
            profile.note ||
            profile.stayOriginal !== undefined ||
            profile.timeout
        )
            next.set(serial, profile);
        else next.delete(serial);
        const owners = this.index(next);
        const temp = `${this.path}.${randomUUID()}.tmp`;
        try {
            writeFileSync(temp, JSON.stringify(Object.fromEntries(next), null, 2) + "\n", {
                mode: 0o600,
                flag: "wx",
            });
            renameSync(temp, this.path);
        } catch {
            throw Error("无法保存设备档案，请检查配置目录的写入权限");
        }
        this.profiles = next;
        this.owners = owners;
    }
}
