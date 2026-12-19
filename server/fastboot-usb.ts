// Keep the native dependency optional, including at type-check time.
const usbModule = "usb";

interface Descriptor {
    bInterfaceClass: number;
    bInterfaceSubClass: number;
    bInterfaceProtocol: number;
    bInterfaceNumber: number;
    bAlternateSetting: number;
}

interface Endpoint {
    direction: "in" | "out";
    transferType: number;
    descriptor: { wMaxPacketSize: number };
    makeTransfer(
        timeout: number,
        done: (error: Error | undefined, buffer: Buffer, actual: number) => void,
    ): { submit(buffer: Buffer): void; cancel(): void };
}

interface Device {
    deviceDescriptor: { iSerialNumber: number };
    configDescriptor?: { interfaces: Descriptor[][] };
    interfaces?: {
        descriptor: Descriptor;
        endpoints: Endpoint[];
        claim(): void;
        releaseAsync(): Promise<void>;
    }[];
    open(defaultConfig?: boolean): void;
    close(): void;
    getStringDescriptor(index: number, done: (error?: Error, value?: string) => void): void;
}

async function loadUsb(): Promise<{ getDeviceList(): Device[] }> {
    return import(usbModule);
}

export async function usbAvailable(): Promise<boolean> {
    try {
        return typeof (await loadUsb()).getDeviceList === "function";
    } catch {
        return false;
    }
}

function isFastboot(d: Descriptor) {
    return (
        d.bInterfaceClass === 0xff && d.bInterfaceSubClass === 0x42 && d.bInterfaceProtocol === 3
    );
}

// node-usb shares Device objects. Concurrent searches can share the serial read on a
// live handle, but only its owner may close it. Never cache across opens.
const opened = new WeakMap<Device, Promise<string>>();

function open(device: Device, configure: boolean) {
    if (device.interfaces || opened.has(device)) throw Error("Fastboot device busy");
    try {
        device.open(configure);
    } catch (error) {
        // open(true) may fail while building interfaces after opening the handle.
        if (device.interfaces) device.close();
        throw error;
    }
    // Wait for the control transfer (1s native timeout) before closing, even on abort.
    const serial = new Promise<string>((resolve, reject) => {
        device.getStringDescriptor(device.deviceDescriptor.iSerialNumber, (error, value) => {
            if (error || !value) reject(error ?? Error("Missing USB serial"));
            else resolve(value);
        });
    });
    opened.set(device, serial);
    return serial;
}

function close(device: Device) {
    opened.delete(device);
    device.close();
}

async function findTarget(serial: string, signal: AbortSignal) {
    const usb = await loadUsb();
    signal.throwIfAborted();
    let target: Device | undefined;
    for (const device of usb.getDeviceList()) {
        const matches = device.configDescriptor?.interfaces.flat().filter(isFastboot);
        if (!matches?.length || !device.deviceDescriptor.iSerialNumber) continue;
        signal.throwIfAborted();
        const probe = opened.get(device) ?? open(device, false).finally(() => close(device));
        const value = await probe;
        signal.throwIfAborted();
        if (value !== serial) continue;
        if (target || matches.length !== 1) throw Error("Ambiguous Fastboot target");
        target = device;
    }
    if (!target) throw Error("Fastboot target not found");
    return target;
}

function fastbootInterface(device: Device) {
    const interfaces = device.interfaces?.filter(i => isFastboot(i.descriptor));
    if (interfaces?.length !== 1) throw Error("Expected one Fastboot interface");
    const [iface] = interfaces;
    // node-usb claims by array index. Do not switch configurations or alternate settings.
    if (
        iface.descriptor.bAlternateSetting !== 0 ||
        device.interfaces?.[iface.descriptor.bInterfaceNumber] !== iface
    )
        throw Error("Unsupported Fastboot interface");
    const input = iface.endpoints.find(ep => ep.direction === "in");
    const output = iface.endpoints.find(ep => ep.direction === "out");
    if (
        !input ||
        !output ||
        iface.endpoints.length !== 2 ||
        iface.endpoints.some(
            ep => ep.transferType !== 2 || ![64, 512, 1024].includes(ep.descriptor.wMaxPacketSize),
        )
    )
        throw Error("Expected Fastboot bulk endpoints");
    return { iface, input, output };
}

function transfer(endpoint: Endpoint, buffer: Buffer, signal: AbortSignal) {
    signal.throwIfAborted();
    return new Promise<number>((resolve, reject) => {
        const request = endpoint.makeTransfer(5000, (error, _buffer, actual) => {
            signal.removeEventListener("abort", cancel);
            if (signal.aborted) reject(signal.reason);
            else if (error) reject(error);
            else resolve(actual);
        });
        const cancel = () => {
            // Cancellation is asynchronous. Only the completion callback makes release safe.
            try {
                request.cancel();
            } catch {
                // Still wait for completion or the native transfer timeout.
            }
        };
        signal.addEventListener("abort", cancel, { once: true });
        try {
            request.submit(buffer);
        } catch (error) {
            signal.removeEventListener("abort", cancel);
            reject(error);
        }
    });
}

async function readResponses(input: Endpoint, signal: AbortSignal) {
    // A whole SuperSpeed packet fits, so oversized responses aren't silently truncated.
    const buffer = Buffer.alloc(1024);
    const packets: Buffer[] = [];
    while (packets.length < 1024) {
        const size = await transfer(input, buffer, signal);
        if (!Number.isInteger(size) || size < 4 || size > 256)
            throw Error("Bad Fastboot packet size");
        const status = buffer.toString("latin1", 0, 4);
        packets.push(Buffer.from(buffer.subarray(0, size)));
        if (status === "OKAY" || status === "FAIL") return packets;
        if (status !== "INFO" && status !== "TEXT") throw Error("Unsupported Fastboot response");
    }
    throw Error("Too many Fastboot responses");
}

// The caller authorizes the exact command and locks the serial. Check framing only;
// send the original bytes once, without translating or retrying even a short write.
export async function exchangeUsb(
    serial: string,
    command: Buffer,
    signal: AbortSignal,
): Promise<Buffer[]> {
    signal.throwIfAborted();
    if (!serial || !command.length || command.length > 4096)
        throw Error("Invalid Fastboot request");
    const bytes = Buffer.from(command);
    if (bytes.some(byte => byte < 0x20 || byte > 0x7e)) throw Error("Invalid Fastboot command");

    const stop = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const device = await findTarget(serial, stop);
    stop.throwIfAborted();
    const check = open(device, true);
    try {
        if ((await check) !== serial) throw Error("Fastboot serial changed");
        const { iface, input, output } = fastbootInterface(device);
        stop.throwIfAborted();
        let packets: Buffer[];
        iface.claim();
        try {
            if ((await transfer(output, bytes, stop)) !== bytes.length)
                throw Error("Short Fastboot write");
            packets = await readResponses(input, stop);
        } finally {
            await iface.releaseAsync();
        }
        stop.throwIfAborted();
        return packets;
    } finally {
        close(device);
    }
}
