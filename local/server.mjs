import { createServer } from "node:http";
import { Readable } from "node:stream";
import worker from "../src/index.js";
import { openDatabase } from "./db.mjs";
import { fileBackups } from "./kv.mjs";

const dbPath = process.env.HOME_DB_PATH;
const backupPath = process.env.HOME_BACKUP_PATH;
if (!dbPath || !backupPath) throw new Error("HOME_DB_PATH and HOME_BACKUP_PATH are required.");

const DB = openDatabase(dbPath);
const env = {
  DB,
  HOME_BACKUPS: fileBackups(backupPath),
  REGISTRATION_LIMITER: DB.registrationLimiter(),
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || "",
  PROXY_SHARED_SECRET: process.env.PROXY_SHARED_SECRET || "",
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || "",
  CORS_ORIGIN: process.env.CORS_ORIGIN || "*",
  CREEM_API_KEY: process.env.CREEM_API_KEY || "",
  CREEM_WEBHOOK_SECRET: process.env.CREEM_WEBHOOK_SECRET || "",
  STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY || "",
  STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET || "",
  SITE_ORIGIN: process.env.SITE_ORIGIN || "",
};
const host = process.env.HOME_BIND_HOST || "127.0.0.1";
const port = Number(process.env.HOME_PORT || 8084);
const maxBodyBytes = 30 * 1024 * 1024;

const server = createServer(async (incoming, outgoing) => {
  try {
    if (incoming.url === "/__health") {
      const integrity = DB.sqlite.prepare("PRAGMA quick_check").get();
      outgoing.writeHead(integrity.quick_check === "ok" ? 200 : 503, { "content-type": "application/json" });
      outgoing.end(JSON.stringify({ ok: integrity.quick_check === "ok" }));
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of incoming) {
      size += chunk.length;
      if (size > maxBodyBytes) {
        outgoing.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const method = incoming.method || "GET";
    const request = new Request(new URL(incoming.url || "/", "http://localhost"), {
      method,
      headers: incoming.headers,
      ...(["GET", "HEAD"].includes(method) ? {} : { body: Buffer.concat(chunks) }),
    });
    const response = await worker.fetch(request, env);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
    else outgoing.end();
  } catch (error) {
    console.error("local api error", error);
    if (!outgoing.headersSent) outgoing.writeHead(500, { "content-type": "application/json" });
    outgoing.end(JSON.stringify({ error: "Server error" }));
  }
});

server.listen(port, host, () => console.log(`Home API listening on ${host}:${port}`));
