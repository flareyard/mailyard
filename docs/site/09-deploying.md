---
summary: Running Mailyard through Flareyard or deploying it yourself, and what differs between the two.
---

# Self-deploy or Flareyard

Mailyard runs entirely in your own Cloudflare account: a Worker with D1, R2, Queues, Workflows and Durable Objects, using Cloudflare Email Routing to receive and Email Sending to send. There are two ways to put it there. Both give you the same app.

## Through Flareyard

Flareyard deploys Mailyard into your Cloudflare account with one click, using an OAuth grant you give it. You never paste a Cloudflare token or a key.

- **Updates:** a new Mailyard release shows in Flareyard; **Update** deploys it, applies the database migrations and waits for `/healthz` to answer before marking it running. Your data and settings stay.
- **Signing in:** **Open Mailyard** in Flareyard signs you in. Flareyard checks you own the install and hands you over; your first visit makes you the workspace's owner.
- **Cloudflare features:** domain checks, quota and reputation, DNS fixes and routing rules work without extra tokens, because Flareyard makes those calls with your grant.

## Self-deploy

Mailyard works without Flareyard. From a checkout of the repository:

```sh
bun install
bun run deploy
```

That builds the web app, creates the queues, deploys the Worker (Wrangler makes the database and bucket), applies the migrations and sets the signing secrets. It is safe to run again. It ends by printing a one-time claim link: open it, name the workspace and yourself, and you're the owner, signed in. `bun run claim-link https://<your address>` prints a new one.

### If the account already has Mailyard's database or bucket

A first deploy connects to a D1 database named `mailyard` and an R2 bucket named `mailyard-store`. If Mailyard isn't deployed in the account but that database has tables, or that bucket exists, `bun run deploy` stops before changing anything and says what it found. To use them on purpose, or to finish a first deploy that failed partway, run `bun run deploy --use-existing`. To start empty, export what you want to keep, remove them, and deploy again.

### If you're locked out

Sign-in links arrive by email. If sending isn't set up yet, or the owner can't read that inbox, print a link instead:

```sh
bun run owner-link https://<your address>
```

It signs in the workspace's owner, works once within 15 minutes, and is recorded in the audit log. It needs Wrangler signed in to the Cloudflare account Mailyard runs in. On a Flareyard install, **Open Mailyard** signs the owner in without email.

Some screens need a Cloudflare API token that a self-deploy sets as a Worker secret (Flareyard installs don't need them):

| Secret | Turns on |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_EMAIL_READ_TOKEN` | Sending quota and reputation. |
| `CLOUDFLARE_EMAIL_WRITE_TOKEN` | Pushing suppressions to Cloudflare. |
| `CLOUDFLARE_DNS_TOKEN` | Zone status, DNS checks and fixes, and catching routing rules that already claim an address. |
| `CLOUDFLARE_ANALYTICS_TOKEN` | Mail Email Routing refused before it reached Mailyard. |

Set each with `printf %s "$VALUE" | wrangler secret put NAME`, so the value stays out of your shell history.

## What differs

| | Flareyard | Self-deploy |
|---|---|---|
| Sign-in | Through Flareyard, or email | Email (the claim link makes the owner) |
| Updates | **Update** in Flareyard | `git pull` and `bun run deploy` |
| Cloudflare features | Through your OAuth grant | Through the tokens above |
| Your data | In your account | In your account |

The `/v1/session/flareyard/*` routes exist only on Flareyard installs; on a self-deploy they answer 404 and aren't in `{{origin}}/openapi.json`.

## Health

- `GET {{origin}}/healthz` answers without a key and checks that the database can be read and can save. It answers 503 when either fails, with `database` set to `unreachable` or `read-only`.
- `read-only` usually means your Cloudflare account has reached its D1 storage limit. Mailyard emails the owner within the hour and once a day until it's fixed (this needs `MAILYARD_SYSTEM_FROM` or `DEFAULT_FROM`). Mail that arrives meanwhile is kept and filed once saving works again.
- **Settings → Undelivered mail** lists messages that arrived but aren't in any mailbox, with the reason and a **Try again** button.
- `GET {{origin}}/v1/health` (admin key) reports sending, domains and quota.
