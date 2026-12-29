import type { Extensions } from "../shared/admin.js";

// Smart socket service names are privileged on the host. Only opt-in literal
// device requests with a vendor namespace can cross this boundary, never wildcards.
const adbVendor = /^(?:vendor|odm|oem)(?:[._-][\w.-]+)?:[\x20-\x7e]{0,511}$/;
const disallowed =
    /flash|erase|format|lock|wipe|download|upload|reboot|bootloader|reset|partition/i;

export function validateExtensions(input: Extensions): Extensions {
    const adb = input?.adb;
    if (
        !Array.isArray(adb) ||
        adb.length > 16 ||
        adb.some(
            v =>
                typeof v !== "string" ||
                !adbVendor.test(v) ||
                v.includes("*") ||
                v.trim() !== v ||
                disallowed.test(v),
        )
    )
        throw Error("ADB 仅支持逐条登记的厂商诊断请求，每类最多 16 条");
    if (!Array.isArray(input.fastboot) || input.fastboot.length !== 0)
        throw Error("Fastboot 不支持厂商扩展");
    return { adb: [...new Set(adb)], fastboot: [] };
}
