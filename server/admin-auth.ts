import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprint } from "../shared/wire.js";

type Login = { origin: string; digest: string; expires: number };
type Settings = {
    version: 1;
    enabled: boolean;
    salt: string;
    hash: string;
    sessions: Login[];
};
const hex = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const token = () => randomBytes(32).toString("hex");
const digest = (value: string) => fingerprint(Buffer.from(value));

function derive(password: string, salt: string) {
    return new Promise<Buffer>((resolve, reject) => {
        scrypt(
            password,
            Buffer.from(salt, "hex"),
            32,
            { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 },
            (error, key) => (error ? reject(error) : resolve(key)),
        );
    });
}

function read(path: string): Settings | undefined {
    let data;
    try {
        data = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
        throw Error("无法读取 admin.json，请检查管理设置");
    }
    if (
        data?.version !== 1 ||
        typeof data.enabled !== "boolean" ||
        !hex(data.salt) ||
        !hex(data.hash) ||
        !Array.isArray(data.sessions) ||
        data.sessions.length > 32 ||
        !data.sessions.every(
            (s: Login) =>
                typeof s?.origin === "string" && hex(s.digest) && Number.isSafeInteger(s.expires),
        )
    )
        throw Error("无效的 admin.json，请检查管理设置");
    return data;
}

// A login is valid on exactly one origin, including the port. Never accept the
// local bootstrap link on an HTTPS listener or after a password has been set.
export class AdminAuth {
    private path: string;
    private settings?: Settings;
    private attempts = new Map<string, { count: number; until: number }>();
    private pending = 0;

    constructor(
        home: string,
        private local: string,
        private bootstrap: string,
    ) {
        this.path = join(home, "admin.json");
        this.settings = read(this.path);
    }
    get configured() {
        return !!this.settings;
    }
    get enabled() {
        return this.settings?.enabled ?? false;
    }

    private save(next: Settings) {
        const tmp = `${this.path}.${randomUUID()}.tmp`;
        try {
            writeFileSync(tmp, JSON.stringify(next) + "\n", {
                flag: "wx",
                mode: 0o600,
                flush: true,
            });
            renameSync(tmp, this.path);
        } catch {
            rmSync(tmp, { force: true });
            throw Error("管理设置保存失败，请检查目录权限");
        }
        this.settings = next;
    }
    authorize(origin: string, value?: string) {
        if (!value || !hex(value)) return;
        if (!this.settings)
            return origin === this.local && value === this.bootstrap ? digest(value) : undefined;
        if (origin !== this.local && !this.enabled) return;
        const id = digest(value);
        return this.valid(id, origin) ? id : undefined;
    }
    valid(id: string, origin: string) {
        if (!this.settings) return origin === this.local && id === digest(this.bootstrap);
        return this.settings.sessions.some(
            s => s.digest === id && s.origin === origin && s.expires > Date.now(),
        );
    }
    private issue(settings: Settings, origin: string, remember: boolean) {
        const value = token();
        const sessions = settings.sessions.filter(s => s.expires > Date.now()).slice(-31);
        const expires = Date.now() + (remember ? 7 * 24 : 8) * 3600000;
        sessions.push({ digest: digest(value), origin, expires });
        this.save({ ...settings, sessions });
        return value;
    }
    logout(id: string) {
        const current = this.settings;
        if (!current) throw Error("首次设置密码后可退出登录");
        this.save({ ...current, sessions: current.sessions.filter(s => s.digest !== id) });
    }
    async login(origin: string, address: string, password: unknown, remember: unknown) {
        if (
            !this.settings ||
            typeof password !== "string" ||
            password.length > 128 ||
            typeof remember !== "boolean"
        )
            return;
        const now = Date.now();
        for (const [ip, record] of this.attempts) if (record.until <= now) this.attempts.delete(ip);
        const record = this.attempts.get(address) ?? { count: 0, until: now + 60000 };
        if (this.pending >= 2 || record.count >= 5 || this.attempts.size >= 1024) return "busy";
        record.count++;
        this.attempts.set(address, record);
        this.pending++;
        try {
            const { salt, hash } = this.settings;
            const candidate = await derive(password, salt);
            if (
                !timingSafeEqual(candidate, Buffer.from(hash, "hex")) ||
                salt !== this.settings.salt ||
                (origin !== this.local && !this.enabled)
            )
                return;
            this.attempts.delete(address);
            return this.issue(this.settings, origin, remember);
        } finally {
            this.pending--;
        }
    }
    async configure(id: string, enabled: boolean, password?: string, currentPassword?: string) {
        if (password !== undefined || !this.settings) {
            if (
                typeof password !== "string" ||
                password.trim().length < 12 ||
                password.length > 128
            )
                throw Error("管理密码须为 12 至 128 个字符");
            if (this.settings) {
                if (
                    typeof currentPassword !== "string" ||
                    currentPassword.length > 128 ||
                    !timingSafeEqual(
                        await derive(currentPassword, this.settings.salt),
                        Buffer.from(this.settings.hash, "hex"),
                    )
                )
                    throw Error("当前管理密码不正确");
            }
            const salt = token();
            const hash = (await derive(password, salt)).toString("hex");
            if (!this.valid(id, this.local)) throw Error("请重新登录");
            // Rotate all sessions, including the bootstrap token, in the same write.
            return this.issue({ version: 1, enabled, salt, hash, sessions: [] }, this.local, false);
        }
        if (!this.valid(id, this.local)) throw Error("请重新登录");
        const sessions = this.settings.sessions.filter(s => enabled || s.origin === this.local);
        this.save({ ...this.settings, enabled, sessions });
    }
}
