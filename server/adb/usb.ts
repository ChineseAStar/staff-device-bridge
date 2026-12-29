import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";

// Only for a Linux ADB daemon that kept a detached row across replug. The
// serial identifies the phone; the devpath and inodes only pin this enumeration.
export async function usbEnumeration(serial: string, usb: string, aliases: Set<string>) {
    const root = "/sys/bus/usb/devices";
    const devices = await readdir(root);
    let matched = false;
    for (const name of devices) {
        if (name.includes(":")) continue;
        let value: string;
        try {
            value = (await readFile(`${root}/${name}/serial`, "utf8")).replace(/\n$/, "");
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw e;
        }
        if (!aliases.has(value)) continue;
        if (matched || value !== serial || name !== usb) return;
        matched = true;
    }
    if (!matched) return;
    const path = `${root}/${usb}`;
    const physical = await realpath(path);
    if (
        !physical.startsWith("/sys/devices/") ||
        /\/(?:virtual|vhci_hcd(?:\.\d+)?)\//.test(physical)
    )
        return;
    let adb: bigint | undefined;
    for (const name of await readdir(path)) {
        if (!name.startsWith(`${usb}:`)) continue;
        const info = await readFile(`${path}/${name}/uevent`, "utf8");
        if (!/^INTERFACE=255\/66\/(1|3)$/m.test(info)) continue;
        if (adb || !/^INTERFACE=255\/66\/1$/m.test(info) || !/^DRIVER=usbfs$/m.test(info)) return;
        adb = (await stat(`${path}/${name}`, { bigint: true })).ino;
    }
    if (!adb) return;
    const [device, bus, number, dev] = await Promise.all([
        stat(path, { bigint: true }),
        readFile(`${path}/busnum`, "utf8"),
        readFile(`${path}/devnum`, "utf8"),
        readFile(`${path}/dev`, "utf8"),
    ]);
    if (!/^\d{1,3}\n$/.test(bus) || !/^\d{1,3}\n$/.test(number)) return;
    const minor = (Number(bus) - 1) * 128 + Number(number) - 1;
    if (
        Number(bus) !== Number(usb.split("-", 1)[0]) ||
        Number(number) < 1 ||
        Number(number) > 127 ||
        dev !== `189:${minor}\n`
    )
        return;
    const node = `/dev/bus/usb/${bus.trim().padStart(3, "0")}/${number.trim().padStart(3, "0")}`;
    const file = await lstat(node, { bigint: true });
    if (
        !file.isCharacterDevice() ||
        file.rdev !== BigInt((189 << 8) | (minor & 255) | ((minor & ~255) << 12))
    )
        return;
    return `${device.ino}:${adb}:${file.ino}`;
}
