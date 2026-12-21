import { randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprint } from "../shared/wire.js";
import { rememberDays } from "../shared/admin.js";

type Login = { origin: string; digest: string; expires: number; remember?: boolean };
type Settings = {
    version: 2;
    initial?: boolean;
    salt: string;
    hash: string;
    sessions: Login[];
};
const day = 86400000;
const hex = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const token = () => randomBytes(32).toString("hex");
const digest = (value: string) => fingerprint(Buffer.from(value));
const privateFile = { flag: "wx", mode: 0o600, flush: true };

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

async function credentials(password: string): Promise<Settings> {
    const salt = token();
    const hash = (await derive(password, salt)).toString("hex");
    return { version: 2, salt, hash, sessions: [] };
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
        (data?.version !== 2 && !(data?.version === 1 && typeof data.enabled === "boolean")) ||
        !hex(data.salt) ||
        !hex(data.hash) ||
        !Array.isArray(data.sessions) ||
        data.sessions.length > 32 ||
        !data.sessions.every(
            (s: Login) =>
                typeof s?.origin === "string" &&
                hex(s.digest) &&
                Number.isSafeInteger(s.expires) &&
                (s.remember === undefined || typeof s.remember === "boolean"),
        )
    )
        throw Error("无效的 admin.json，请检查管理设置");
    // 0.2.1 sessions have no remember flag. Keep their original expiry and never
    // infer a permanent login from a short-lived tab. The host now controls reachability.
    return {
        version: 2,
        salt: data.salt,
        hash: data.hash,
        sessions: data.sessions,
        initial: data.version === 2 && data.initial === true,
    };
}

function save(path: string, next: Settings) {
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
        writeFileSync(tmp, JSON.stringify(next) + "\n", privateFile);
        renameSync(tmp, path);
    } catch {
        rmSync(tmp, { force: true });
        throw Error("管理设置保存失败，请检查目录权限");
    }
}

export class AdminAuth {
    private attempts = new Map<string, { count: number; until: number }>();
    private pending = 0;
    private constructor(
        private path: string,
        private initialPath: string,
        private settings: Settings,
    ) {}

    static async open(home: string) {
        const path = join(home, "admin.json");
        const initialPath = join(home, "admin-password.txt");
        let settings = read(path);
        if (!settings) {
            const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
            const password = Array.from(
                { length: 8 },
                () => alphabet[randomInt(alphabet.length)],
            ).join("");
            settings = await credentials(password);
            settings.initial = true;
            // Never overwrite or adopt a stray password file, even if two instances start together.
            try {
                writeFileSync(initialPath, password + "\n", privateFile);
            } catch {
                throw Error(`无法创建初始密码文件 ${initialPath}，请检查目录权限或移走遗留文件`);
            }
            try {
                save(path, settings);
            } catch (error) {
                rmSync(initialPath, { force: true });
                throw error;
            }
        }
        if (settings.initial && existsSync(initialPath))
            console.log(`Initial admin password file: ${initialPath}`);
        return new AdminAuth(path, initialPath, settings);
    }
    private commit(next: Settings) {
        save(this.path, next);
        this.settings = next;
    }
    private find(id: string, origin: string) {
        return this.settings.sessions.find(
            s => s.digest === id && s.origin === origin && s.expires > Date.now(),
        );
    }
    authorize(origin: string, value?: string) {
        if (!value || !hex(value)) return;
        return this.find(digest(value), origin)?.digest;
    }
    valid(id: string, origin: string) {
        return !!this.find(id, origin);
    }
    renew(id: string, origin: string) {
        const current = this.find(id, origin);
        const expires = Date.now() + rememberDays * day;
        // The visible dashboard polls every two seconds; persist at most once per day.
        if (!current?.remember || expires - current.expires < day) return;
        const sessions = this.settings.sessions.map(s => (s === current ? { ...s, expires } : s));
        this.commit({ ...this.settings, sessions });
    }
    private issue(settings: Settings, origin: string, remember: boolean) {
        const value = token();
        const sessions = settings.sessions.filter(s => s.expires > Date.now()).slice(-31);
        const expires = Date.now() + (remember ? rememberDays * day : 8 * 3600000);
        sessions.push({ digest: digest(value), origin, expires, remember });
        this.commit({ ...settings, sessions });
        return value;
    }
    logout(id: string) {
        this.commit({
            ...this.settings,
            sessions: this.settings.sessions.filter(s => s.digest !== id),
        });
    }
    private async verify(address: string, password: unknown) {
        if (typeof password !== "string" || password.length > 128) return false;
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
                salt !== this.settings.salt
            )
                return false;
            this.attempts.delete(address);
            return true;
        } finally {
            this.pending--;
        }
    }
    async login(origin: string, address: string, password: unknown, remember: unknown) {
        if (typeof remember !== "boolean") return;
        const verified = await this.verify(address, password);
        return verified === true ? this.issue(this.settings, origin, remember) : verified;
    }
    async changePassword(
        id: string,
        origin: string,
        address: string,
        currentPassword: unknown,
        password: unknown,
    ) {
        if (typeof password !== "string" || password.trim().length < 8 || password.length > 128)
            throw Error("管理密码须为 8 至 128 个字符");
        const verified = await this.verify(address, currentPassword);
        if (verified === "busy") throw Error("操作过于频繁，请一分钟后重试");
        if (!verified) throw Error("当前管理密码不正确");
        if (password === currentPassword) throw Error("新密码不能与当前密码相同");
        const next = await credentials(password);
        const login = this.find(id, origin);
        if (!login) throw Error("请重新登录");
        const removeInitial = this.settings.initial;
        // Replace all sessions in the same write. Only this browser gets the new token.
        const value = this.issue(next, origin, !!login.remember);
        if (removeInitial) {
            try {
                rmSync(this.initialPath, { force: true });
            } catch {
                console.warn(`旧密码已失效，请手动移除初始密码文件 ${this.initialPath}`);
            }
        }
        return value;
    }
}
