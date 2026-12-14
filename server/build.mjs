import { build } from "esbuild";
import path from "node:path";

/**
 * Cloudflare runtime module adapters for the Node.js server runtime.
 * - `cloudflare:sockets` -> real Node.js net/tls implementation (`src/cf_sockets.ts`)
 *   so official upstream `worker-mailer` (SMTP_CONFIG) works unmodified.
 * - `cloudflare:email` -> lightweight `EmailMessage` container shim.
 */
const CF_EMAIL_STUB = `export class EmailMessage {
    constructor(from, to, raw) { this.from = from; this.to = to; this.raw = raw; }
    setReject(reason) {}
}
export default { EmailMessage };`;

const cfAdaptersPlugin = {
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
            contents: CF_EMAIL_STUB,
            loader: "js",
        }));
    },
};

/**
 * Bundle the worker code + node adapter into a single ESM file.
 * Runtime deps stay external: better-sqlite3 is native, @aws-sdk/* is huge and
 * only needed for the optional S3 attachment feature, @hono/node-server is the
 * HTTP glue. `npm install --omit=dev` on the target host provides them.
 */
await build({
    entryPoints: ["src/entry.ts"],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    outfile: "dist/server.js",
    external: ["better-sqlite3", "@aws-sdk/*", "@hono/node-server"],
    loader: {
        // mail-parser-wasm-worker imports the wasm as a module; inline it as
        // bytes so initSync can compile it under plain Node
        ".wasm": "binary",
    },
    plugins: [cfAdaptersPlugin],
    banner: {
        js: [
            "import { createRequire as __createRequire } from 'node:module';",
            "const require = __createRequire(import.meta.url);",
        ].join("\n"),
    },
    minify: false,
    sourcemap: false,
    logLevel: "info",
});
