import type { Extensions } from "../shared/admin.js";

// Smart socket service names are privileged on the host. Only opt-in literal
// device requests with a vendor namespace can cross this boundary, never wildcards.
const adbVendor = /^(?:vendor|odm|oem)(?:[._-][\w.-]+)?:[\x20-\x7e]{0,511}$/;
const usbVendor = /^(?:oem |odm:|vendor:)[\x21-\x7e][\x20-\x7e]{0,510}$/;
const disallowed =
    /flash|erase|format|lock|wipe|download|upload|reboot|bootloader|reset|partition/i;

export function validateExtensions(input: Extensions) {
    function list(values: string[], pattern: RegExp, label: string) {
        if (
            !Array.isArray(values) ||
            values.length > 16 ||
            values.some(
                v =>
                    typeof v !== "string" ||
                    !pattern.test(v) ||
                    v.includes("*") ||
                    v.trim() !== v ||
                    disallowed.test(v),
            )
        )
            throw Error(`${label} 仅支持逐条登记的厂商诊断请求，每类最多 16 条`);
        return [...new Set(values)];
    }
    return {
        adb: list(input?.adb, adbVendor, "ADB"),
        fastboot: list(input?.fastboot, usbVendor, "Fastboot"),
    };
}
