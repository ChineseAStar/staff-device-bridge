import { createConnection, type Socket } from "node:net";

const OKAY = Buffer.from("OKAY");
const CLOSE_STDIN = Buffer.from([4, 0, 0, 0, 0]);
const MAX_OUTPUT = 256 * 1024;

class ShellError extends Error {}

// Set before the first write that may deliver the command, not when selecting
// a transport. Once set, even a write error cannot prove non-delivery.
export interface ShellDispatch {
    sent: boolean;
}

async function execute(
    socket: Socket,
    transport: number,
    command: string,
    signal: AbortSignal,
    dispatch: ShellDispatch,
    valid?: () => boolean,
) {
    const chunks = socket[Symbol.asyncIterator]();
    let pending: Buffer = Buffer.alloc(0);
    // Smart socket replies and shell frames can be split or coalesced at any byte.
    async function read(target: Buffer) {
        let offset = 0;
        while (offset < target.length) {
            if (!pending.length) {
                const { value, done } = await chunks.next();
                if (done) throw new ShellError("ADB Shell 连接提前关闭");
                pending = value;
            }
            const count = pending.copy(target, offset);
            pending = pending.subarray(count);
            offset += count;
        }
    }
    async function request(service: string) {
        socket.write(Buffer.byteLength(service).toString(16).padStart(4, "0") + service);
        const status = Buffer.alloc(4);
        await read(status);
        return status.equals(OKAY);
    }

    if (
        !(await request(`host:transport-id:${transport}`)) ||
        pending.length ||
        socket.readableLength
    )
        throw new ShellError("ADB 无法选择指定设备");
    signal.throwIfAborted();
    if (valid && !valid()) throw new ShellError("管理会话已结束");
    dispatch.sent = true;
    if (!(await request(`shell,v2,raw:${command}`)))
        throw new ShellError("无法启动 Android Shell v2");
    socket.write(CLOSE_STDIN);

    // Shell v2: one channel byte, a little-endian uint32 length, then the payload.
    const header = Buffer.alloc(5);
    const output = Buffer.alloc(MAX_OUTPUT);
    let size = 0;
    for (;;) {
        await read(header);
        const channel = header[0];
        const length = header.readUInt32LE(1);
        if (channel === 3 && length === 1) {
            const exit = Buffer.alloc(1);
            await read(exit);
            return { output: output.toString("utf8", 0, size), exit: exit[0] };
        }
        if (channel !== 1 && channel !== 2) throw new ShellError("ADB Shell 响应格式错误");
        if (length > MAX_OUTPUT - size) throw new ShellError("ADB Shell 输出超过 256 KiB");
        await read(output.subarray(size, size + length));
        size += length;
    }
}

export async function runShell(
    port: number,
    transport: number,
    command: string,
    signal: AbortSignal,
    valid?: () => boolean,
    dispatch: ShellDispatch = { sent: false },
): Promise<{ output: string; exit: number; elapsed: number }> {
    if (
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        !Number.isSafeInteger(transport) ||
        transport <= 0
    )
        throw new Error("ADB 端口或设备无效");
    if (
        typeof command !== "string" ||
        !command.trim() ||
        command.includes("\0") ||
        Buffer.byteLength(command) > 4096
    )
        throw new Error("请输入有效的 Shell 命令（最多 4096 字节）");

    const start = performance.now();
    const timeout = AbortSignal.timeout(30_000);
    const stop = AbortSignal.any([signal, timeout]);
    let socket: Socket | undefined;
    try {
        stop.throwIfAborted();
        socket = createConnection({ host: "127.0.0.1", port, signal: stop });
        const result = await execute(socket, transport, command, stop, dispatch, valid);
        stop.throwIfAborted();
        return { ...result, elapsed: Math.round(performance.now() - start) };
    } catch (error) {
        if (signal.aborted) throw new Error("ADB Shell 已停止");
        if (timeout.aborted) throw new Error("ADB Shell 执行超时（30 秒）");
        if (error instanceof ShellError) throw error;
        throw new Error("ADB Shell 连接失败或已中断");
    } finally {
        socket?.destroy();
    }
}
