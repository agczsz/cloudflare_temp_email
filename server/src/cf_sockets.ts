import net from "node:net";
import tls from "node:tls";

/**
 * Node.js implementation of Cloudflare Workers' `cloudflare:sockets` module.
 *
 * Enables official upstream `worker-mailer` (SMTP_CONFIG) to run unmodified on
 * the Node.js VPS runtime, including direct TLS (`secureTransport: "on"`),
 * plain TCP (`"off"`), and STARTTLS upgrade (`"starttls"` + `socket.startTls()`).
 */

if (typeof (Uint8Array.prototype as any).toBase64 !== "function") {
    (Uint8Array.prototype as any).toBase64 = function toBase64(this: Uint8Array): string {
        return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString("base64");
    };
}

export interface SocketAddress {
    hostname: string;
    port: number;
}

export interface SocketOptions {
    secureTransport?: "off" | "on" | "starttls";
    allowHalfOpen?: boolean;
}

export interface SocketInfo {
    remoteAddress?: string;
    localAddress?: string;
}

export interface CloudflareSocket {
    readonly readable: ReadableStream<Uint8Array>;
    readonly writable: WritableStream<Uint8Array>;
    readonly opened: Promise<SocketInfo>;
    readonly closed: Promise<void>;
    close(): Promise<void>;
    startTls(options?: { expectedServerHostname?: string }): CloudflareSocket;
}

function parseAddress(address: string | SocketAddress): SocketAddress {
    if (typeof address === "string") {
        const lastColon = address.lastIndexOf(":");
        if (lastColon <= 0) {
            throw new Error(`Invalid socket address: ${address}`);
        }
        return {
            hostname: address.slice(0, lastColon).replace(/^\[|\]$/g, ""),
            port: Number(address.slice(lastColon + 1)),
        };
    }
    return address;
}

function wrapNodeSocket(
    rawSocket: net.Socket | tls.TLSSocket,
    hostname: string,
    isTls: boolean,
    alreadyConnected: boolean,
): CloudflareSocket {
    let upgradedToTls = false;
    let closedResolve!: () => void;
    let closedReject!: (err: unknown) => void;
    const closed = new Promise<void>((resolve, reject) => {
        closedResolve = resolve;
        closedReject = reject;
    });
    // Prevent unhandled rejection when caller does not await `closed`
    closed.catch(() => {});

    let openedResolve!: (info: SocketInfo) => void;
    let openedReject!: (err: unknown) => void;
    const opened = new Promise<SocketInfo>((resolve, reject) => {
        openedResolve = resolve;
        openedReject = reject;
    });
    opened.catch(() => {});

    const socketInfo = (): SocketInfo => ({
        remoteAddress: rawSocket.remoteAddress,
        localAddress: rawSocket.localAddress,
    });

    if (alreadyConnected) {
        openedResolve(socketInfo());
    } else {
        const connectEvent = isTls ? "secureConnect" : "connect";
        rawSocket.once(connectEvent, () => openedResolve(socketInfo()));
    }

    let readableController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let readableClosed = false;

    const onData = (chunk: Buffer) => {
        if (upgradedToTls || readableClosed || !readableController) return;
        readableController.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    };
    const onEnd = () => {
        if (upgradedToTls || readableClosed) return;
        readableClosed = true;
        try {
            readableController?.close();
        } catch {
            /* already closed */
        }
    };
    const onError = (err: Error) => {
        openedReject(err);
        if (upgradedToTls) return;
        if (!readableClosed) {
            readableClosed = true;
            try {
                readableController?.error(err);
            } catch {
                /* already closed/errored */
            }
        }
        closedReject(err);
    };
    const onClose = () => {
        if (upgradedToTls) return;
        if (!readableClosed) {
            readableClosed = true;
            try {
                readableController?.close();
            } catch {
                /* already closed */
            }
        }
        closedResolve();
    };

    rawSocket.on("data", onData);
    rawSocket.on("end", onEnd);
    rawSocket.on("error", onError);
    rawSocket.on("close", onClose);

    const readable = new ReadableStream<Uint8Array>({
        start(controller) {
            readableController = controller;
        },
        cancel() {
            readableClosed = true;
            if (!upgradedToTls && !rawSocket.destroyed) {
                rawSocket.destroy();
            }
        },
    });

    const writable = new WritableStream<Uint8Array>({
        write(chunk) {
            return new Promise<void>((resolve, reject) => {
                if (upgradedToTls) {
                    reject(new Error("Socket has been upgraded to TLS"));
                    return;
                }
                const buf = chunk instanceof Uint8Array ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) : Buffer.from(chunk);
                rawSocket.write(buf, (err) => (err ? reject(err) : resolve()));
            });
        },
        close() {
            return new Promise<void>((resolve) => {
                if (upgradedToTls || rawSocket.destroyed) {
                    resolve();
                    return;
                }
                rawSocket.end(() => resolve());
            });
        },
        abort(reason) {
            if (!upgradedToTls && !rawSocket.destroyed) {
                rawSocket.destroy(reason instanceof Error ? reason : undefined);
            }
        },
    });

    return {
        readable,
        writable,
        opened,
        closed,
        async close() {
            if (!rawSocket.destroyed) {
                rawSocket.end();
                rawSocket.destroy();
            }
            await closed.catch(() => {});
        },
        startTls(tlsOpts?: { expectedServerHostname?: string }): CloudflareSocket {
            if (isTls) {
                throw new Error("Socket is already using TLS");
            }
            upgradedToTls = true;
            rawSocket.pause();
            rawSocket.off("data", onData);
            rawSocket.off("end", onEnd);
            rawSocket.off("error", onError);
            rawSocket.off("close", onClose);

            const servername = tlsOpts?.expectedServerHostname || hostname;
            const tlsSocket = tls.connect({
                socket: rawSocket,
                servername: net.isIP(servername) ? undefined : servername,
                rejectUnauthorized: process.env.SMTP_TLS_INSECURE === "true" ? false : true,
            });
            rawSocket.resume();
            return wrapNodeSocket(tlsSocket, servername, true, false);
        },
    };
}

export function connect(address: string | SocketAddress, options?: SocketOptions): CloudflareSocket {
    const { hostname, port } = parseAddress(address);
    const secureTransport = options?.secureTransport ?? "off";
    const allowHalfOpen = options?.allowHalfOpen ?? false;

    if (secureTransport === "on") {
        const tlsSocket = tls.connect({
            host: hostname,
            port,
            servername: net.isIP(hostname) ? undefined : hostname,
            rejectUnauthorized: process.env.SMTP_TLS_INSECURE === "true" ? false : true,
            allowHalfOpen,
        });
        return wrapNodeSocket(tlsSocket, hostname, true, false);
    }

    const tcpSocket = net.connect({
        host: hostname,
        port,
        allowHalfOpen,
    });
    return wrapNodeSocket(tcpSocket, hostname, false, false);
}

export default { connect };
