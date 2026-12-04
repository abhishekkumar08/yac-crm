# yac-crm sell-ready design (2026-11-12)

Implements `~/Downloads/yac-docs/sell-ready/STANDARD.md` v1. The gap audit is
`~/Downloads/yac-docs/sell-ready/yac-crm-gaps.md`.

## 1. Modes and tenancy

| Setting | Hosted | Self-hosted |
|---|---|---|
| `YAC_MODE` | `hosted` | `self-hosted` (default) |
| Orgs | Many. Public sign-up creates one (on the Trial plan) | Exactly one, created by the first-run setup wizard. Sign-up returns 404 |
| Database | Postgres (`DATABASE_URL`) | Postgres, or SQLite (`CRM_DB` file) for small installs (up to ~50 users) |
| Plan source | Subscription (mock billing provider) | Signed licence file; no licence = 30-day trial |

Every business table has `org_id`. A user, session, record, file, view, report, metadata row and setting belongs to
exactly one org. Ids from another org are simply not found (404). A person who works for two orgs has two accounts
(Slack-style workspaces); each org has a URL-safe `slug` ("workspace").

Metadata (objects, fields, layouts, currencies) is cached per org in memory and tagged with `orgs.meta_version`; each
request compares the version (already loaded with the org row) and reloads on change, so several app instances stay
consistent.

## 2. Data layer

`server/store/` gives one async interface over SQLite (`node:sqlite`) and Postgres (`pg`; PGlite in tests):
`all`, `get`, `run`, `exec`, `tx(fn)`. SQL uses `?` placeholders; the Postgres adapter rewrites them. JSON field
access goes through dialect helpers (`json_extract` vs `->>`). Transactions use AsyncLocalStorage, so nested calls
join the open transaction (savepoints). SQLite transactions are serialised so concurrent requests never interleave.

Migrations live in `server/migrations/` and run on start (or `npm run migrate`). The legacy single-company SQLite
file is backed up, then moved into a "Default" org with row counts checked.

## 3. Auth contract (web and mobile)

| Endpoint | Purpose |
|---|---|
| `GET /api/public/config` | `{ mode, signupOpen, setupNeeded, defaultOrg, version }` |
| `GET /api/public/orgs/:slug` | Sign-in screen brand: `{ slug, name, brand, sso: [{id, label}] }` (404 if unknown or closed) |
| `GET /api/public/orgs/:slug/logo/:variant` | `light`, `dark` or `favicon` image |
| `POST /api/auth/login` | `{ org?, email, password, client?: "web"\|"mobile" }` → `{ user, org }` + cookie, or `{ user, org, token }` for mobile; or `{ mfaRequired: true, mfaToken }` |
| `POST /api/auth/mfa` | `{ mfaToken, code, client? }` → same as login |
| `POST /api/auth/logout` | Ends the session (cookie or bearer) |
| `GET /api/auth/sso/:org/:provider/start?client=&redirect=` | 302 to the IdP |
| `GET /api/auth/sso/callback` | Web: cookie + 302 to `/`. Mobile: 302 to an allow-listed `redirect` with `?code=` |
| `POST /api/auth/sso/exchange` | `{ code }` → `{ user, org, token }` (one-time, 2-minute code) |
| `POST /api/auth/forgot`, `POST /api/auth/reset` | Password reset by emailed link |
| `GET /api/public/invites/:token`, `POST /api/auth/accept-invite` | Join an org from an invite |
| `POST /api/signup` | Hosted only: `{ orgName, slug?, name, email, password, acceptTerms, marketing? }` |
| `GET/POST /api/setup` | Self-hosted first run: `{ orgName, name, email, password, acceptTerms, licence? }` |
| `GET /api/me` | User plus `org: { id, slug, name, brand, plan, features, limits, usage, readOnly, trialEndsAt, billingStatus }` |

Mobile clients send `Authorization: Bearer <token>` (stored per workspace). Cookies stay for the web app.
`org` may be omitted on login in self-hosted mode.

Errors: 401 sign-in failed (one generic message), 423 account locked, 429 rate-limited, 402 plan problem with
`code`: `READ_ONLY` (licence expired / billing unpaid / org closing), `PLAN_LIMIT` (`limit`: seats, records, storage,
customObjects), `FEATURE_LOCKED` (`feature`).

## 4. Roles

| Profile | Can |
|---|---|
| Owner | Everything, plus plan and billing, licence, danger zone, transfer ownership |
| Admin | Setup and admin console except owner-only sections |
| Standard | Records per sharing rules |
| Read-only | Read per sharing rules; every write is 403 |

## 5. Plans (data in `server/plans.js`; prices in `docs/PRICING.md`, proposals)

| Plan | Seats | Records | Storage | Custom objects | Features |
|---|---|---|---|---|---|
| Trial (14 days hosted, 30 days self-hosted without licence) | 5 | 5,000 | 1 GB | 5 | Growth features |
| Starter | 10 | 25,000 | 5 GB | 5 | Core CRM, reports, dashboards, email, files |
| Growth | 50 | 250,000 | 50 GB | 25 | + automation, approvals, multi-currency, remove "Powered by YAC" |
| Enterprise | unlimited | unlimited | 500 GB | unlimited | + SSO, audit-log export, custom domain field |

## 6. Licence (self-hosted)

`{ "payload": { licenceId, product: "yac-crm", org, plan, seats, issuedAt, expiresAt, graceDays }, "signature" }`,
Ed25519 over the canonical (sorted-key) JSON of `payload`. Public key in `server/licence-key.js`. The issuer
(keypair + `issue.mjs`) lives in `~/Downloads/dev/side-projects/yac-licence-issuer/`, never in this repo. After
`expiresAt` the app warns for `graceDays` (default 14), then becomes read-only until a new licence is uploaded.

## 7. Billing (hosted)

`BillingProvider` interface; only `MockBillingProvider` exists (test mode: card ending 4242 succeeds, 0002 fails).
Subscription states: `trialing → active → past_due → unpaid → canceled`. Failed renewals retry on days 1, 3 and 7;
`unpaid` makes the org read-only. A jobs runner (in-process every minute, single-instance via a DB lock, or
`npm run jobs` from cron) handles trials, renewals, dunning, retention and org closure.
