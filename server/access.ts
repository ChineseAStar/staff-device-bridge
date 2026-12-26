import { validGroup } from "../shared/client.js";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Action, ClientView, Grant, GrantSnapshot, GroupView } from "../shared/admin.js";
import type { Devices } from "./devices.js";

interface Member {
    id: string;
    name: string;
    group?: string;
    personal?: GrantSnapshot;
    usb?: true;
    usbDevices?: string[];
}

// Empty mixed assignments are still a distinct personal identity. Never infer
// the control type from which devices happen to be online or assigned.
export function sameMode(
    client: Pick<ClientView, "usb" | "usbDevices">,
    usb: boolean | undefined,
    mixed: boolean,
) {
    if (usb === false && !mixed) usb = undefined;
    return client.usb === usb && (client.usbDevices !== undefined) === mixed;
}

type GroupAction = Extract<Action, { op: "join" | "group" | "deleteGroup" }>;

// Only approved identities are stored. A group membership references its grant;
// individual grants never create a group, even when two display names match.
export class Access {
    private path: string;
    private members = new Map<string, Member>();
    private groups = new Map<string, GroupView>();

    constructor(
        private devices: Devices,
        home: string,
    ) {
        this.path = join(home, "access.json");
        let data;
        try {
            data = JSON.parse(readFileSync(this.path, "utf8"));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw error;
        }
        if (
            !Array.isArray(data?.groups) ||
            !Array.isArray(data.members) ||
            data.version !==
                (data.members.some((row: Member) => row?.usbDevices !== undefined) ? 2 : 1)
        )
            throw Error("无效的授权记录");
        // USB grants keep the ID used by wait-ready across a Server restart.
        // Restore these entries first: a shared grant may reference the same phone.
        for (const row of data.members) {
            const mixed = row?.usbDevices !== undefined;
            if (
                mixed &&
                (!Array.isArray(row.usbDevices) || row.usb !== undefined || row.group !== undefined)
            )
                throw Error("无效的混合授权");
            if ((!mixed && row?.usb !== true) || !Array.isArray(row.targets)) continue;
            // Early v1 USB records may lack deviceId. Mixed USB targets always pin it.
            const pinned = row.targets.filter(
                (target: { deviceId?: string }) => target?.deviceId !== undefined,
            );
            if (mixed && pinned.length !== row.usbDevices.length)
                throw Error("混合授权的设备编号不一致");
            for (const target of pinned) {
                if (mixed && !row.usbDevices.includes(target.deviceId))
                    throw Error("无效的 USB 设备编号");
                this.devices.restore(target.serial, target.hardware, target.deviceId);
            }
        }
        for (const row of data.groups) {
            if (
                !validGroup(row?.name) ||
                this.groups.has(row.name) ||
                row.usb !== undefined ||
                row.usbDevices !== undefined
            )
                throw Error("权限组无效或重复");
            this.groups.set(row.name, {
                name: row.name,
                revision: randomUUID(),
                ...this.restore(row.targets),
            });
        }
        for (const row of data.members) {
            if (
                typeof row?.id !== "string" ||
                !/^[a-f0-9]{64}$/.test(row.id) ||
                this.members.has(row.id) ||
                typeof row.name !== "string" ||
                !/^[-\w.]{1,64}$/.test(row.name)
            )
                throw Error("授权身份无效或重复");
            const { id, name, group, usb, usbDevices } = row;
            if (usb !== undefined && (usb !== true || group !== undefined))
                throw Error("无效的 USB 独占授权");
            if (group === undefined) {
                const personal = { ...this.restore(row.targets), revision: randomUUID() };
                this.members.set(id, { id, name, personal, usb, usbDevices });
            } else {
                if (!this.groups.has(group) || row.targets !== undefined)
                    throw Error("成员的组授权不一致");
                this.members.set(id, { id, name, group });
            }
        }
        this.checkMembers(this.members);
    }
    private checkMembers(members: Map<string, Member>) {
        const reserved = new Set<string>();
        for (const { personal, usb, usbDevices } of members.values()) {
            if (!personal) continue;
            for (const id of usb ? personal.devices : (usbDevices ?? [])) {
                if (!personal.devices.includes(id)) throw Error("USB 独占设备必须属于本次分配");
                const d = this.devices.entries.get(id);
                if (!d?.hardware || d.remote) throw Error("USB 独占仅可分配本机 USB 设备");
                if (reserved.has(d.hardware)) throw Error("该手机已授权给其他 USB 独占客户端");
                reserved.add(d.hardware);
            }
        }
    }
    private restore(targets: unknown): Grant {
        if (!Array.isArray(targets) || targets.length > 32) throw Error("无效的设备授权列表");
        const devices: string[] = [],
            fastboot: string[] = [];
        const seen = new Set<string>();
        for (const target of targets) {
            if (typeof target?.fastboot !== "boolean" || seen.has(target.hardware))
                throw Error("重复或无效的设备授权");
            const id = this.devices.restore(target.serial, target.hardware);
            seen.add(target.hardware);
            devices.push(id);
            if (target.fastboot) {
                if (this.devices.entries.get(id)?.remote)
                    throw Error("不允许对远程设备授予 Fastboot");
                fastboot.push(id);
            }
        }
        return { devices, fastboot };
    }
    private targets(grant: Grant, usbDevices?: string[]) {
        return grant.devices.map(id => {
            const d = this.devices.entries.get(id);
            if (!d?.hardware) throw Error("找不到已授权的设备");
            return {
                deviceId: usbDevices?.includes(id) ? d.id : undefined,
                serial: d.serial,
                hardware: d.hardware,
                fastboot: grant.fastboot.includes(id),
            };
        });
    }
    private commit(members: Map<string, Member>, groups = this.groups) {
        const data = {
            // v1 readers must not interpret mixed USB grants as ordinary shared access.
            version: [...members.values()].some(m => m.usbDevices !== undefined) ? 2 : 1,
            groups: Array.from(groups.values(), g => ({ name: g.name, targets: this.targets(g) })),
            members: Array.from(members.values(), m => ({
                id: m.id,
                name: m.name,
                group: m.group,
                usb: m.usb,
                usbDevices: m.usbDevices,
                targets:
                    m.personal &&
                    this.targets(m.personal, m.usb ? m.personal.devices : m.usbDevices),
            })),
        };
        const temp = `${this.path}.${randomUUID()}.tmp`;
        try {
            writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", {
                mode: 0o600,
                flag: "wx",
                flush: true,
            });
            renameSync(temp, this.path);
        } catch {
            rmSync(temp, { force: true });
            throw Error("保存授权失败，请检查配置目录的写入权限");
        }
        this.members = members;
        this.groups = groups;
    }
    listGroups() {
        return Array.from(this.groups.values());
    }
    listMembers() {
        return this.members.values();
    }
    member(id: string) {
        return this.members.get(id);
    }
    grant(id: string): GrantSnapshot | undefined {
        const member = this.members.get(id);
        return member?.group ? this.groups.get(member.group) : member?.personal;
    }
    validate(
        previous: Grant | undefined,
        devices: string[],
        fastboot: string[] = [],
        exported?: (id: string) => boolean,
        switching?: (id: string) => boolean,
    ): Grant {
        if (
            !Array.isArray(devices) ||
            devices.length > 32 ||
            !Array.isArray(fastboot) ||
            new Set(fastboot).size !== fastboot.length
        )
            throw Error("请选择最多 32 台设备");
        if (
            fastboot.some(
                id =>
                    !devices.includes(id) ||
                    this.devices.entries.get(id)?.remote ||
                    (!this.devices.fastboot && !previous?.fastboot.includes(id)),
            )
        )
            throw Error("Fastboot 仅可授权给选中的本地 USB 设备");
        const seen = new Set<string>();
        for (const id of devices) {
            const d = this.devices.entries.get(id);
            if (!d?.hardware) throw Error("设备身份不明");
            if (seen.has(d.hardware)) throw Error("同一客户端或组不能重复分配同一手机的多个入口");
            seen.add(d.hardware);
            if (
                !previous?.devices.includes(id) ||
                switching?.(id) ||
                (fastboot.includes(id) && !previous.fastboot.includes(id))
            ) {
                if (d.state !== "device" && d.state !== "fastboot" && !exported?.(id))
                    throw Error("请先确认设备在线");
                if (d.state === "fastboot" && !fastboot.includes(id))
                    throw Error("请单独勾选 Fastboot 权限，或等待设备返回 Android");
            }
        }
        return { devices, fastboot };
    }
    assign(id: string, name: string, personal: Grant, usb?: boolean, usbDevices?: string[]) {
        const previous = this.members.get(id);
        if (usb === false && usbDevices === undefined) usb = undefined;
        if (
            (usb !== undefined && (usb !== true || usbDevices !== undefined)) ||
            (usbDevices !== undefined && !Array.isArray(usbDevices)) ||
            (previous && (previous.group || !sameMode(previous, usb, usbDevices !== undefined)))
        )
            throw Error("接入方式不符，请先撤销原授权");
        const members = new Map(this.members).set(id, {
            id,
            name,
            personal: { ...personal, revision: randomUUID() },
            usb,
            usbDevices,
        });
        this.checkMembers(members);
        this.commit(members);
    }
    revoke(id: string) {
        const member = this.members.get(id);
        if (!member) return;
        const members = new Map(this.members);
        members.delete(id);
        const groups = new Map(this.groups);
        if (member.group) {
            const group = groups.get(member.group)!;
            groups.set(group.name, { ...group, revision: randomUUID() });
        }
        this.commit(members, groups);
    }
    createGroup(name: string, devices: string[], fastboot: string[]) {
        if (!validGroup(name)) throw Error("无效的权限组名");
        if (this.groups.has(name)) throw Error("权限组已存在");
        if (!Array.isArray(fastboot)) throw Error("无效的 Fastboot 授权列表");
        const grant = this.validate(undefined, devices, fastboot);
        const groups = new Map(this.groups);
        groups.set(name, { name, revision: randomUUID(), ...grant });
        this.commit(this.members, groups);
    }
    // A pending request carries no authority. Check the revision displayed to
    // the approver before binding the identity, even on concurrent first joins.
    change(action: GroupAction, clientName?: string) {
        const { group, revision } = action;
        if (!validGroup(group)) throw Error("无效的权限组名");
        const current = this.groups.get(group);
        if ((current?.revision ?? null) !== revision || (!current && action.op !== "join"))
            throw Error("权限组已变更，请重新核对后审批");
        const groups = new Map(this.groups);
        const members = new Map(this.members);
        if (action.op === "deleteGroup") {
            groups.delete(group);
            for (const member of members.values())
                if (member.group === group) members.delete(member.id);
        } else {
            if (action.op === "join") {
                if (!clientName || members.has(action.client)) throw Error("该申请已处理");
                if (current && (action.devices !== undefined || action.fastboot !== undefined))
                    throw Error("入组审批不能修改现有权限");
                members.set(action.client, { id: action.client, name: clientName, group });
            }
            if (!current || action.op === "group") {
                if (!action.devices || (!current && !action.devices.length))
                    throw Error("创建权限组时请选择设备");
                const grant = this.validate(current, action.devices, action.fastboot);
                groups.set(group, { name: group, revision: randomUUID(), ...grant });
            } else {
                // The membership shown at approval time has changed too.
                groups.set(group, { ...current, revision: randomUUID() });
            }
        }
        this.commit(members, groups);
    }
    disableFastboot() {
        const groups = new Map(this.groups);
        const members = new Map(this.members);
        let changed = false;
        for (const g of groups.values())
            if (g.fastboot.length) {
                changed = true;
                groups.set(g.name, { ...g, revision: randomUUID(), fastboot: [] });
            }
        for (const m of members.values())
            if (m.personal?.fastboot.length) {
                changed = true;
                members.set(m.id, {
                    ...m,
                    personal: { ...m.personal, fastboot: [], revision: randomUUID() },
                });
            }
        if (changed) this.commit(members, groups);
    }
}
