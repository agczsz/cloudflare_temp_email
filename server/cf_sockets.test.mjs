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
