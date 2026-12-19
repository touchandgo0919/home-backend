# home-backend

Home's production API runs only on Oracle AMD-2 (`129.225.207.16`). Nginx
proxies `/api/` to the Node container on `127.0.0.1:8084`; SQLite is stored at
`/srv/home-data/home.sqlite`. The live Compose file is
`/srv/home-api/compose.yml`, with versioned code under
`/srv/home-api/releases/` and `/srv/home-api/current` pointing to the active
release. See the [production architecture](../docs/home-deployment-architecture.html).

## Safe backend release

For the toolbox and billing release, apply `migrations/0010_tool_items.sql` and
`migrations/0011_pro_billing.sql`, then `migrations/0012_creem.sql` then `migrations/0013_late_checkout.sql`,
`migrations/0014_coupon_lifetime.sql` and `migrations/0015_payment_guards.sql` once after the verified pre-release backup, before
starting the updated API and scheduled backup code. Both read the new tables.
Deploy the frontend last.
Notes, tasks and bookmark organization (bulk move & tags) are free for all
signed-in accounts. Link checking, automatic backups and BlueLock require Pro
(fixed annual plan: $9.99 USD for a 365-day pass or annual renewal, supporting 5%–100% OFF
coupons in 5% steps). Full backups include notes, tasks, coupons and orders.
Creem USD checkout uses separate products for the one-time pass and renewable subscription. Configure
`CREEM_API_KEY` (products read, checkouts write, discounts write) and
`CREEM_WEBHOOK_SECRET` in the private server environment. Subscribe
`https://home.zhaoyouning.com/api/billing/webhooks/creem` to checkout.completed,
subscription.paid and refund.created. Use the Home checkout button so payment
is linked to an account. The public product link alone cannot identify a user.
Coupons apply to the first year. Full discounts unlock 365 days by default or lifetime Pro when explicitly selected,
independently of the coupon redemption deadline and
without a recurring payment. New CNY and manual orders are disabled. A cancellation releases the local reservation
and withdraws the checkout-specific discount. An already open Creem tab may still
accept payment. Honor verified late payments without consuming a replacement
order's coupon slot. Existing manual orders retain their handling.
Platform and tenant administrators have free access. Only platform administrators
can manage coupons. Process Creem refunds through Creem. A full refund (including
multiple successful partial refunds) revokes only its own transaction. The
original coupon stays redeemed. Refund IDs and payment periods are backed up.
An active grant or a pending order prevents another checkout for the same tenant.

The bookmark restore flow merges only collections and bookmarks.

1. Take and validate a fresh backup with `systemctl start home-amd2-backup.service`.
   Check its result and the SHA-256 manifest on the restricted offsite SFTP store.
2. Review pending SQLite migrations and apply only those required by the new code.
   Never run `scripts/rebuild_database.sql` on production.
3. Upload the code to a new `/srv/home-api/releases/` directory, switch
   `/srv/home-api/current`, and rebuild/restart the Compose service.
4. Run `docker compose -f /srv/home-api/compose.yml exec -T home-api node
   /app/local/verify.mjs` and `PRAGMA integrity_check;`, then test real login,
   registration, backup recovery and tenant isolation.

The daily backup timer runs at 03:00 Asia/Shanghai. Full JSON snapshots are
private and kept for 35 days. Public account exports never include Tokens.
Recovery merges the selected account's bookmarks; it must not overwrite other
tenants or current credentials. For a full recovery, restore into a separate
database first and compare against production before switching files.

## Development

`npm test` uses Node.js 22.13+ and an isolated in-memory database. For a
local API, set `HOME_DB_PATH` and `HOME_BACKUP_PATH` to private development
paths before running `npm run dev`. The Worker-compatible request handler is
used by the Node adapter; no Cloudflare Home deployment exists.

## Registration and permissions

`POST /api/auth/register` accepts a navigation name and a client-generated
64-character lowercase hexadecimal `registration_key`. The key is a private
recovery credential: the extension must persist it before submitting. A
transaction creates a tenant, editor Token and default collection. Retrying
with the key recovers the same account but never restores a revoked Token.
Names must contain 1–40 characters; client-supplied roles and tenant IDs are
ignored. The local API rate-limits failed logins and registration attempts.

Global tenant management requires the platform Token or the original
`zhaotao` account's primary administrator Token. Other administrator Tokens
manage only their own tenant; editors manage only their own categories and
bookmarks.

## Data and Pro endpoints

- `GET /api/collections`: lightweight collection list.
- `GET /api/bookmarks/check?url=...`: normalized duplicate lookup.
- `POST /api/bookmarks`: atomic duplicate check; `request_id` makes retries idempotent.
- `GET /api/trash`, `POST /api/trash/restore`: 30-day account-scoped recovery.
- `GET /api/data/export`: account data without credentials.
- `POST /api/data/import/preview`, `POST /api/data/import`: validated merge that preserves other accounts and Tokens.
- `GET /api/backups`, `GET /api/backups/:id`: account-scoped backup list and checksum-verified download.
- `POST /api/backups/run`: platform-only manual backup.
- `GET /api/pro/status`, `GET /api/pro/organize`: plan and organizer data.
- `POST /api/pro/bookmarks/move`, `POST /api/pro/bookmarks/tag`, `PUT /api/pro/bookmarks/:id/tags`: Pro organization tools.
- `POST /api/pro/links/check`: cached link checks; never deletes bookmarks.

The Pro preview has no payment endpoint. Entitlements belong to tenant IDs;
the platform administrator can grant time-limited preview access. Google
Sign-In uses verified Google ID tokens and issues expiring session Tokens.

Migrations `0007_library_tools.sql`, `0008_pro_tools.sql`, and
`0009_auth_hardening.sql` were included in the AMD-2 migration. Inspect
future SQL against the current SQLite schema before applying it.
