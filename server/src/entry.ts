/**
 * Node entry point for cloudflare_temp_email on a VPS.
 *
 * Reuses the official worker code (HTTP API, email handler, scheduled cleanup,
 * official SMTP_CONFIG via worker-mailer) and provides minimal VPS adapters:
 *   DB            -> SQLite file (D1-compatible adapter, better-sqlite3)
 *   KV            -> SQLite-backed key/value store
 *   AI            -> Workers AI REST API (optional)
 *   RATE_LIMITER  -> in-memory fixed window
 *   ASSETS        -> static files from the built frontend dist
 *   cloudflare:sockets -> Node.js net/tls adapter for official worker-mailer
 *
 * Listens on:
 *   PORT      (HTTP API + frontend, default 48321)
 *   SMTP_PORT (SMTP ingestion, default 25, restricted to DOMAINS)
 */
import path from "node:path";
import fs from "node:fs";
import { serve } from "@hono/node-server";

import worker from "../../worker/src/worker";
import { loadConfig } from "./config";
import { D1Database } from "./d1";
import { KVNamespaceShim } from "./kv";
import { createAiBinding } from "./ai";
import { createRateLimiter } from "./ratelimit";
import { createAssets } from "./assets";
import { startSmtpServer } from "./smtp";
import type { ServerConfig } from "./config";

function execStatementsBestEffort(db: D1Database, sql: string, label: string): void {
    const cleaned = sql.replace(/--[^\r\n]*/g, "");
    for (const rawStmt of cleaned.split(";")) {
        const stmt = rawStmt.trim();
        if (!stmt) continue;
        try {
            db.exec(`${stmt};`);
        } catch (e: any) {
            console.warn(`[db] ${label} statement skipped: ${String(e.message).split("\n")[0]}`);
        }
    }
}

function migrate(db: D1Database, dbFile: string): void {
    const repoRoot = path.resolve(import.meta.dirname ?? ".", "..", "..");
    const schemaFile = path.join(repoRoot, "db", "schema.sql");
    const schemaSql = fs.existsSync(schemaFile) ? fs.readFileSync(schemaFile, "utf8") : "";
    if (schemaSql) {
        execStatementsBestEffort(db, schemaSql, "schema.sql");
        console.log(`[db] schema applied from db/schema.sql`);
    } else {
        console.warn(`[db] schema.sql not found at ${schemaFile}`);
    }
    // apply dated migration patches statement-by-statement so ALTER TABLE adds new columns on existing DBs
    const dbDir = path.join(repoRoot, "db");
    if (fs.existsSync(dbDir)) {
        for (const f of fs.readdirSync(dbDir).sort()) {
            if (!f.endsWith(".sql") || f === "schema.sql") continue;
            execStatementsBestEffort(db, fs.readFileSync(path.join(dbDir, f), "utf8"), f);
        }
    }
    // second pass ensures schema.sql indexes referencing newly migrated columns are created
    if (schemaSql) {
        execStatementsBestEffort(db, schemaSql, "schema.sql (post-patch)");
    }
    void dbFile;
}

async function main() {
    const cfg: ServerConfig = loadConfig();
    fs.mkdirSync(path.dirname(cfg.DB_PATH), { recursive: true });

    const d1 = new D1Database(cfg.DB_PATH);
    migrate(d1, cfg.DB_PATH);

    const domains: string[] = Array.isArray(cfg.DOMAINS)
        ? cfg.DOMAINS
        : typeof cfg.DOMAINS === "string" ? JSON.parse(cfg.DOMAINS) : [];
    const defaultDomains: string[] = Array.isArray(cfg.DEFAULT_DOMAINS)
        ? cfg.DEFAULT_DOMAINS
        : typeof cfg.DEFAULT_DOMAINS === "string" ? JSON.parse(cfg.DEFAULT_DOMAINS) : domains;
    const allDomains = [...new Set([...domains, ...defaultDomains])];

    const env: any = {
        ...cfg,
        DB: d1,
        KV: new KVNamespaceShim(d1),
        AI: createAiBinding(cfg),
        RATE_LIMITER: createRateLimiter(cfg),
        ASSETS: createAssets(cfg.FRONTEND_DIST),
    };

    // @hono/node-server calls fetch(request) without env — inject ours here.
    const nodeFetch = (request: Request) =>
        worker.fetch(request, env, { waitUntil: () => { } } as any);

    const httpServer = serve({ fetch: nodeFetch, port: cfg.PORT, hostname: cfg.HOST }, (info) => {
        console.log(`[http] listening on http://${info.address}:${info.port} (frontend: ${cfg.FRONTEND_DIST})`);
        console.log(`[http] domains: ${allDomains.join(", ")}`);
        console.log(`[http] ai binding: ${env.AI ? "REST (key configured)" : "not configured -> regex fallback"}`);
        console.log(`[http] outbound mail: ${cfg.SMTP_CONFIG ? "official SMTP_CONFIG (worker-mailer)" : "not configured"}`);
    });

    startSmtpServer({
        port: cfg.SMTP_PORT,
        host: cfg.SMTP_HOST || "0.0.0.0",
        allowedDomains: allDomains,
        onMessage: (message) => worker.email(message as any, env, { waitUntil: () => { } } as any),
        forward: async (_message, rcptTo) => {
            console.warn(`[smtp] external forward to ${rcptTo} skipped (Cloudflare Email Routing forward is unavailable on VPS)`);
        },
        reply: async () => {
            console.warn("[smtp] EmailMessage.reply skipped (Cloudflare Email Routing reply is unavailable on VPS)");
        },
    });

    // daily scheduled cleanup (same handler the Workers cron triggered)
    const timer = setInterval(() => {
        worker.scheduled({ cron: "0 0 * * *" } as any, env, { waitUntil: () => { } } as any)
            .catch((e: any) => console.error("[cron] scheduled cleanup error:", e));
    }, 24 * 3600 * 1000);
    timer.unref();

    const shutdown = () => {
        console.log("[shutdown] closing...");
        httpServer.close();
        d1.close();
        process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
}

main().catch((e) => {
    console.error("fatal:", e);
    process.exit(1);
});
