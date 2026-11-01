// Usage: node scripts/hash-legacy-tokens.mjs private-tokens.json private-hash-updates.sql
// Input: JSON output from:
//   npx wrangler d1 execute homepage --remote --json --command \
//     "SELECT 'tenants' AS table_name, id, admin_token AS token FROM tenants UNION ALL SELECT 'tenant_tokens', id, token FROM tenant_tokens"
// Converts plaintext Tokens in D1 to sha256:<hex> without rotating user credentials.
import fs from "node:fs";
import { createHash } from "node:crypto";

const PREFIX = "sha256:";
const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("Input JSON and output SQL paths required.");

const rows = JSON.parse(fs.readFileSync(input, "utf8")).flatMap((item) => item.results || []);
const quote = (value) => "'" + String(value).replaceAll("'", "''") + "'";
const hash = (value) => PREFIX + createHash("sha256").update(value).digest("hex");

const statements = [];
let alreadyHashed = 0;
for (const row of rows) {
  if (!Number.isSafeInteger(row.id) || typeof row.token !== "string" || !row.token) {
    throw new Error("Invalid row in input JSON.");
  }
  if (row.token.startsWith(PREFIX)) {
    alreadyHashed += 1;
    continue;
  }
  const digest = hash(row.token);
  if (row.table_name === "tenants") {
    statements.push(`UPDATE tenants SET admin_token=${quote(digest)} WHERE id=${row.id} AND admin_token=${quote(row.token)};`);
  } else if (row.table_name === "tenant_tokens") {
    statements.push(`UPDATE tenant_tokens SET token=${quote(digest)} WHERE id=${row.id} AND token=${quote(row.token)};`);
  } else {
    throw new Error(`Unknown table_name: ${row.table_name}`);
  }
}

fs.writeFileSync(output, statements.length ? statements.join("\n") + "\n" : "SELECT 1;\n", { mode: 0o600 });
console.log(JSON.stringify({ examined: rows.length, hashed: statements.length, alreadyHashed }));
