import type { Socket } from "node:net";

const VERSION = 0x01000001; // A_VERSION_SKIP_CHECKSUM
const HEADER = 24;
const EMPTY = Buffer.alloc(0);

function checksum(data: Buffer): number {
    let sum = 0;
    for (const byte of data) sum += byte;
    return sum;
}

export class Packets {
    private readonly socket: Socket;
    private version = 0;
    maxPayload = 4096;

    constructor(socket: Socket) {
        this.socket = socket;
    }

    send(
        command: "CNXN" | "OKAY" | "WRTE" | "CLSE",
        arg0: number,
        arg1: number,
        data: Buffer = EMPTY,
    ) {
        if (this.socket.destroyed) return;
        const packet = Buffer.allocUnsafe(HEADER + data.length);
        packet.write(command);
        packet.writeUInt32LE(arg0, 4);
        packet.writeUInt32LE(arg1, 8);
        packet.writeUInt32LE(data.length, 12);
        packet.writeUInt32LE(this.version < VERSION ? checksum(data) : 0, 16);
        packet.writeInt32LE(~packet.readUInt32LE(0), 20);
        data.copy(packet, HEADER);
        if (!this.socket.write(packet)) this.socket.pause();
    }

    listen(
        banner: Buffer,
        receive: (command: string, arg0: number, arg1: number, data: Buffer) => void,
    ) {
        const { socket } = this;
        const header = Buffer.allocUnsafe(HEADER);
        let part: Buffer = header;
        let offset = 0;

        socket.on("data", (chunk: Buffer) => {
            let pos = 0;
            while (pos < chunk.length && !socket.destroyed) {
                const count = chunk.copy(part, offset, pos);
                pos += count;
                offset += count;
                if (offset < part.length) return;
                offset = 0;

                if (part === header) {
                    const length = header.readUInt32LE(12);
                    const magic = ~header.readUInt32LE(0);
                    if (header.readInt32LE(20) !== magic || length > this.maxPayload)
                        return socket.destroy();
                    part = Buffer.allocUnsafe(length);
                    if (length) continue;
                }

                const command = header.toString("latin1", 0, 4);
                const arg0 = header.readUInt32LE(4);
                const arg1 = header.readUInt32LE(8);
                if (!this.version) {
                    if (command !== "CNXN" || arg0 < 0x01000000 || !arg1) return socket.destroy();
                    this.version = Math.min(arg0, VERSION);
                    this.maxPayload = Math.min(arg1, 1024 * 1024);
                } else if (command === "CNXN") {
                    return socket.destroy();
                }
                if (this.version < VERSION && checksum(part) !== header.readUInt32LE(16))
                    return socket.destroy();
                if (command === "CNXN") this.send("CNXN", this.version, this.maxPayload, banner);
                else receive(command, arg0, arg1, part);
                part = header;
            }
        });
        socket.resume();
    }
}
