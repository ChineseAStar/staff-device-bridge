import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generate } from "selfsigned";

export async function certificate(home: string, host: string, name: "admin" | "mobile") {
    const load = async (file: string) =>
        readFile(join(home, file), "utf8").catch(error => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
        });
    const cert = await load(`${name}.crt`);
    const key = await load(`${name}.key`);
    if (cert !== undefined || key !== undefined) {
        if (!cert || !key) throw Error(`请同时提供 ${name}.crt 和 ${name}.key`);
        return { cert, key, generated: false };
    }
    // Independent leaf key per address. Never distribute a CA or reuse the device-channel identity.
    const file = `${name}-${host}.json`;
    const saved = await load(file);
    if (saved) {
        const { cert, key } = JSON.parse(saved);
        return { cert, key, generated: true };
    }
    const pems = await generate([{ name: "commonName", value: host }], {
        keyType: "ec",
        algorithm: "sha256",
        extensions: [
            { name: "basicConstraints", cA: false },
            { name: "extKeyUsage", serverAuth: true },
            { name: "subjectAltName", altNames: [{ type: 7, ip: host }] },
        ],
    });
    const pair = { cert: pems.cert, key: pems.private };
    await writeFile(join(home, file), JSON.stringify(pair), { mode: 0o600, flag: "wx" });
    return { ...pair, generated: true };
}
