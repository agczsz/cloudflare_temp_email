import assert from "node:assert/strict";
import test from "node:test";
import { SMTPServer } from "smtp-server";
import { build } from "esbuild";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

test("cloudflare:sockets Node adapter works end-to-end with worker-mailer (STARTTLS + AUTH PLAIN + reply headers)", async () => {
    // Bundle worker-mailer with our cf_sockets.ts adapter into a temp ESM file
    const outFile = path.join(os.tmpdir(), `worker-mailer-test-${Date.now()}.mjs`);
    await build({
        stdin: {
            contents: `export { WorkerMailer } from "../worker/node_modules/worker-mailer/dist/index.mjs";`,
            resolveDir: process.cwd(),
            loader: "js",
        },
        bundle: true,
        platform: "node",
        format: "esm",
        outfile: outFile,
        plugins: [{
            name: "cf-sockets",
            setup(b) {
                b.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({
                    path: path.resolve("src/cf_sockets.ts"),
                }));
            },
        }],
    });

    const { WorkerMailer } = await import(pathToFileURL(outFile).href);

    let authedUser = null;
    let envelopeFrom = null;
    let envelopeTo = [];
    let rawReceived = "";

    const smtp = new SMTPServer({
        authOptional: false,
        authMethods: ["PLAIN", "LOGIN"],
        onAuth(auth, _session, cb) {
            if (auth.username === "relay@smtp.example.test" && auth.password === "s3cr3t") {
                authedUser = auth.username;
                return cb(null, { user: auth.username });
            }
            cb(new Error("Invalid credentials"));
        },
        onData(stream, session, cb) {
            envelopeFrom = session.envelope.mailFrom?.address || null;
            envelopeTo = session.envelope.rcptTo.map((r) => r.address);
            const chunks = [];
            stream.on("data", (c) => chunks.push(c));
            stream.on("end", () => {
                rawReceived = Buffer.concat(chunks).toString("utf8");
                cb();
            });
        },
    });

    const port = await new Promise((resolve, reject) => {
        smtp.listen(0, "127.0.0.1", () => resolve(smtp.server.address().port));
        smtp.on("error", reject);
    });

    const prevInsecure = process.env.SMTP_TLS_INSECURE;
    process.env.SMTP_TLS_INSECURE = "true";
    try {
        await WorkerMailer.send(
            {
                host: "127.0.0.1",
                port,
                secure: false,
                startTls: true,
                authType: ["plain", "login"],
                credentials: {
                    username: "relay@smtp.example.test",
                    password: "s3cr3t",
                },
            },
            {
                from: { name: "Test Bot", email: "bot@agagag.eu.org" },
                to: { name: "Alice", email: "alice@example.net" },
                subject: "Re: Original thread",
                text: "Hello reply",
                headers: {
                    "In-Reply-To": "<orig-123@example.net>",
                    "References": "<root-001@example.net> <orig-123@example.net>",
                },
            },
        );

        assert.equal(authedUser, "relay@smtp.example.test");
        assert.equal(envelopeFrom, "bot@agagag.eu.org");
        assert.deepEqual(envelopeTo, ["alice@example.net"]);
        assert.match(rawReceived, /^In-Reply-To: <orig-123@example\.net>/m);
        assert.match(rawReceived, /^References: <root-001@example\.net> <orig-123@example\.net>/m);
        assert.match(rawReceived, /^Subject: Re: Original thread/m);
    } finally {
        if (prevInsecure === undefined) delete process.env.SMTP_TLS_INSECURE;
        else process.env.SMTP_TLS_INSECURE = prevInsecure;
        await new Promise((resolve) => smtp.close(resolve));
        fs.rmSync(outFile, { force: true });
    }
});

test("sendRichMailBySmtp emits multipart/related with inline CID and regular attachments", async () => {
    const outFile = path.join(os.tmpdir(), `send-rich-mime-test-${Date.now()}.mjs`);
    await build({
        stdin: {
            contents: `export { sendRichMailBySmtp } from "../worker/src/mails_api/send_mail_api.ts";`,
            resolveDir: process.cwd(),
            loader: "ts",
        },
        bundle: true,
        platform: "node",
        format: "esm",
        outfile: outFile,
        external: ["better-sqlite3", "@aws-sdk/*", "@hono/node-server"],
        loader: { ".wasm": "binary" },
        banner: {
            js: [
                "import { createRequire as __createRequire } from 'node:module';",
                "const require = __createRequire(import.meta.url);",
            ].join("\n"),
        },
        plugins: [{
            name: "cf-adapters",
            setup(b) {
                b.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({
                    path: path.resolve("src/cf_sockets.ts"),
                }));
                b.onResolve({ filter: /^cloudflare:email$/ }, (args) => ({
                    path: args.path,
                    namespace: "cf-stub",
                }));
                b.onLoad({ filter: /.*/, namespace: "cf-stub" }, () => ({
                    contents: "export class EmailMessage { constructor(f,t,r){this.from=f;this.to=t;this.raw=r;} }",
                    loader: "js",
                }));
            },
        }],
    });

    const { sendRichMailBySmtp } = await import(pathToFileURL(outFile).href);

    const captured = [];
    const smtp = new SMTPServer({
        authOptional: false,
        authMethods: ["PLAIN", "LOGIN"],
        onAuth(auth, _session, cb) {
            if (auth.username === "relay@smtp.example.test" && auth.password === "s3cr3t") {
                return cb(null, { user: auth.username });
            }
            cb(new Error("Invalid credentials"));
        },
        onData(stream, session, cb) {
            const chunks = [];
            stream.on("data", (c) => chunks.push(c));
            stream.on("end", () => {
                captured.push({
                    from: session.envelope.mailFrom?.address,
                    to: session.envelope.rcptTo.map((r) => r.address),
                    raw: Buffer.concat(chunks).toString("utf8"),
                });
                cb();
            });
        },
    });

    const port = await new Promise((resolve, reject) => {
        smtp.listen(0, "127.0.0.1", () => resolve(smtp.server.address().port));
        smtp.on("error", reject);
    });

    const smtpOpts = {
        host: "127.0.0.1",
        port,
        secure: false,
        startTls: true,
        authType: ["plain", "login"],
        credentials: {
            username: "relay@smtp.example.test",
            password: "s3cr3t",
        },
    };

    const prevInsecure = process.env.SMTP_TLS_INSECURE;
    process.env.SMTP_TLS_INSECURE = "true";
    try {
        // Case 1: explicit inline CID image + regular attachment
        await sendRichMailBySmtp(smtpOpts, {
            from: "bot@taowi.com",
            to: "user@gmail.com",
            subject: "Re: Inline CID test",
            html: '<p>Hello</p><img src="cid:image1" alt="pic">',
            headers: {
                "In-Reply-To": "<orig-1@taowi.com>",
                "References": "<orig-1@taowi.com>",
            },
            attachments: [
                {
                    filename: "pic.jpg",
                    content_type: "image/jpeg",
                    content: "/9j/4AAQSkZJRg==",
                    encoding: "base64",
                    disposition: "inline",
                    content_id: "image1",
                },
                {
                    filename: "note.txt",
                    contentType: "text/plain",
                    content: Buffer.from("hello file").toString("base64"),
                    disposition: "attachment",
                },
            ],
        });

        // Case 2: inline image only -> top-level multipart/related
        await sendRichMailBySmtp(smtpOpts, {
            from: "bot@taowi.com",
            to: "user@gmail.com",
            subject: "Inline only test",
            html: '<p>Inline</p><img src="cid:img2" alt="inline">',
            attachments: [
                {
                    filename: "inline.jpg",
                    type: "image/jpeg",
                    content: "/9j/4AAQSkZJRg==",
                    disposition: "inline",
                    contentId: "<img2>",
                },
            ],
        });

        assert.equal(captured.length, 2);

        const raw1 = captured[0].raw;
        assert.match(raw1, /Content-Type: multipart\/mixed;/i);
        assert.match(raw1, /Content-Type: multipart\/related;/i);
        assert.match(raw1, /Content-ID: <image1>/i);
        assert.match(raw1, /Content-Disposition: inline; filename="pic\.jpg"/i);
        assert.match(raw1, /Content-Type: image\/jpeg; name="pic\.jpg"/i);
        assert.match(raw1, /Content-Disposition: attachment; filename="note\.txt"/i);
        assert.match(raw1, /^In-Reply-To: <orig-1@taowi\.com>/m);
        assert.match(raw1, /^References: <orig-1@taowi\.com>/m);

        const raw2 = captured[1].raw;
        assert.match(raw2, /Content-Type: multipart\/related;/i);
        assert.doesNotMatch(raw2, /Content-Type: multipart\/mixed;/i);
        assert.match(raw2, /Content-ID: <img2>/i);
        assert.match(raw2, /Content-Disposition: inline; filename="inline\.jpg"/i);
        assert.match(raw2, /Content-Type: image\/jpeg; name="inline\.jpg"/i);
    } finally {
        if (prevInsecure === undefined) delete process.env.SMTP_TLS_INSECURE;
        else process.env.SMTP_TLS_INSECURE = prevInsecure;
        await new Promise((resolve) => smtp.close(resolve));
        fs.rmSync(outFile, { force: true });
    }
});
