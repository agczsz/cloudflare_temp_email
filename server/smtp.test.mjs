import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { startSmtpServer } from "./src/smtp.ts";

function sendRawSmtp(port, { from, to, data }) {
    return new Promise((resolve, reject) => {
        const sock = net.connect({ host: "127.0.0.1", port });
        let buf = "";
        const steps = [
            "EHLO test.local\r\n",
            `MAIL FROM:<${from}>\r\n`,
            `RCPT TO:<${to}>\r\n`,
            "DATA\r\n",
            `${data}\r\n.\r\n`,
            "QUIT\r\n",
        ];
        let step = 0;
        sock.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            if (!buf.endsWith("\r\n")) return;
            const lines = buf.trimEnd().split("\r\n");
            const last = lines[lines.length - 1];
            if (/^\d{3}-/.test(last)) return;
            buf = "";
            if (!/^[23]/.test(last)) {
                sock.destroy();
                reject(new Error(`Unexpected SMTP reply: ${last}`));
                return;
            }
            if (step < steps.length) {
                sock.write(steps[step++]);
            } else {
                sock.end();
                resolve();
            }
        });
        sock.on("error", reject);
    });
}

test("SMTP messages dispatch forwards and auto-replies through the VPS adapter", async () => {
    let forwarded;
    let replied;
    const server = startSmtpServer({
        port: 0,
        host: "127.0.0.1",
        allowedDomains: ["example.test"],
        onMessage: async (message) => {
            await message.forward("forward@example.net");
            await message.reply({
                from: "inbox@example.test",
                to: "sender@example.net",
                raw: Buffer.from("From: inbox@example.test\r\n\r\nauto reply\r\n"),
            });
        },
        forward: async (message, rcptTo) => {
            forwarded = { ...message, rcptTo };
        },
        reply: async (message) => {
            replied = message;
        },
    });
    const port = await new Promise((resolve, reject) => {
        server.server.once("listening", () => resolve(server.server.address().port));
        server.server.once("error", reject);
    });

    try {
        await sendRawSmtp(port, {
            from: "sender@example.net",
            to: "inbox@example.test",
            data: "From: sender@example.net\r\nTo: inbox@example.test\r\nSubject: adapter forwarding test\r\n\r\noriginal message",
        });

        assert.equal(forwarded.from, "sender@example.net");
        assert.equal(forwarded.to, "inbox@example.test");
        assert.equal(forwarded.rcptTo, "forward@example.net");
        assert.match(Buffer.from(forwarded.raw).toString("utf8"), /original message/);
        assert.equal(replied.from, "inbox@example.test");
        assert.equal(replied.to, "sender@example.net");
        assert.match(Buffer.from(replied.raw).toString("utf8"), /auto reply/);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
