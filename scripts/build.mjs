import { createHash } from "node:crypto";
import { chmod, copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { resolve } from "node:path";
import { build } from "esbuild";
import scrcpy from "../server/scrcpy.json" with { type: "json" };

const target = process.argv[2];
if (!["client", "server"].includes(target)) throw Error("Expected client or server");
const root = resolve(import.meta.dirname, "..");
const workspace = resolve(root, "packages", target);
const out = resolve(workspace, "dist");

async function bundleScrcpy() {
    const filename = `scrcpy-server-v${scrcpy.version}`;
    const url = `https://github.com/Genymobile/scrcpy/releases/download/v${scrcpy.version}/${filename}`;
    const local = resolve(root, "tools", filename);
    let data;
    try {
        data = await readFile(local);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
        if (!response.ok) throw Error(`Failed to fetch ${url} (${response.status})`);
        data = Buffer.from(await response.arrayBuffer());
    }
    if (createHash("sha256").update(data).digest("hex") !== scrcpy.sha256)
        throw Error(`SHA256 mismatch for ${filename}`);
    await mkdir(resolve(out, "assets"), { recursive: true });
    await writeFile(resolve(out, "assets", filename), data);
}

async function addLicense(licenses, name, path) {
    const text = (await readFile(path, "utf8")).trim();
    if (!licenses.has(text)) licenses.set(text, []);
    licenses.get(text).push(name);
}

async function clientNotices({ inputs, imports }) {
    for (const { path } of imports) {
        if (!isBuiltin(path)) throw Error(`Unexpected Client runtime dependency: ${path}`);
    }

    // Only count packages that survived tree shaking, using the exact installed copies.
    const packages = new Map();
    for (const [file, { bytesInOutput }] of Object.entries(inputs)) {
        if (!bytesInOutput) continue;
        const match = file.replaceAll("\\", "/").match(/^.*node_modules\/((?:@[^/]+\/)?[^/]+)\//);
        if (!match) continue;
        const name = match[1];
        if (!name.startsWith("@yume-chan/")) throw Error(`Unexpected Client package: ${name}`);
        packages.set(resolve(root, match[0]), name);
    }
    const licenses = new Map();
    for (const [dir, name] of packages) {
        await addLicense(licenses, name, resolve(dir, "LICENSE"));
        if (name === "@yume-chan/scrcpy")
            await addLicense(
                licenses,
                "scrcpy (via @yume-chan/scrcpy)",
                resolve(dir, "scrcpy.LICENSE"),
            );
    }
    let notices = "";
    for (const [text, names] of licenses) {
        notices += `\n/*!\n${names.join(", ")}\n\n${text.replaceAll("*/", "*\\/")}\n*/\n`;
    }
    return notices;
}

async function bundleWeb() {
    const web = resolve(root, "web/out");
    await mkdir(resolve(out, "web"));
    await copyFile(resolve(web, "index.html"), resolve(out, "web/index.html"));
    await cp(resolve(web, "_next/static"), resolve(out, "web/_next/static"), { recursive: true });

    // Server dependencies are installed by npm. Include notices for the Web bundle separately.
    const notices = [
        `scrcpy-server v${scrcpy.version} (unmodified): https://github.com/Genymobile/scrcpy\nSee scrcpy-LICENSE.txt for copyright and license.`,
    ];
    const licenses = new Map();
    for (const name of [
        "next",
        "qrcode.react",
        "react",
        "react-dom",
        "styled-jsx",
        "tinyh264",
        "yuv-buffer",
        "yuv-canvas",
        "@yume-chan/async",
        "@yume-chan/event",
        "@yume-chan/no-data-view",
        "@yume-chan/scrcpy",
        "@yume-chan/scrcpy-decoder-tinyh264",
        "@yume-chan/scrcpy-decoder-webcodecs",
        "@yume-chan/stream-extra",
        "@yume-chan/struct",
    ]) {
        const filename =
            { next: "license.md", "styled-jsx": "license.md", "yuv-buffer": "COPYING" }[name] ??
            "LICENSE";
        await addLicense(licenses, name, resolve(root, "node_modules", name, filename));
    }
    // qrcode.react includes the MIT-licensed TypeScript QR generator in its bundle.
    const react = await readFile(resolve(root, "node_modules/react/LICENSE"), "utf8");
    notices.push(
        `QR Code generator library (TypeScript)\n\n${react.replace(/^Copyright .*$/m, "Copyright (c) Project Nayuki.").trim()}`,
    );
    for (const [text, names] of licenses) notices.push(`${names.join(", ")}\n\n${text}`);
    await writeFile(resolve(out, "THIRD-PARTY-NOTICES.txt"), notices.join("\n\n---\n\n") + "\n");
}

await rm(out, { recursive: true, force: true });
await copyFile(resolve(root, "LICENSE"), resolve(workspace, "LICENSE"));
const outfile = resolve(out, "main.js");
const { metafile, outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: [target === "server" ? "server/main.ts" : "packages/client/src/main.ts"],
    bundle: true,
    platform: "node",
    packages: target === "server" ? "external" : "bundle",
    external: ["ws"], // Server installs ws; clientNotices rejects it for Client.
    metafile: target === "client",
    write: target === "server",
    target: "node24",
    format: "esm",
    outfile,
});
if (target === "client") {
    const notices = await clientNotices(Object.values(metafile.outputs)[0]);
    await mkdir(out, { recursive: true });
    await writeFile(outfile, outputFiles[0].text + notices);
}
await chmod(outfile, 0o755);
if (target === "server") {
    await Promise.all([
        bundleWeb(),
        bundleScrcpy(),
        mkdir(resolve(out, "assets"), { recursive: true }).then(() =>
            Promise.all(
                ["usb-export.py", "gnome-guard.py"].map(file =>
                    copyFile(resolve(root, "server", file), resolve(out, "assets", file)),
                ),
            ),
        ),
        build({
            absWorkingDir: root,
            entryPoints: ["server/adb-probe.ts"],
            bundle: true,
            platform: "node",
            target: "node24",
            format: "esm",
            outfile: resolve(out, "assets/adb-probe.js"),
        }),
    ]);
}
