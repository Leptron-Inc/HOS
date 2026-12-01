# Local development stack

Runs the HOS cell and the Leptron Control Plane together on one machine, against PostgreSQL.
**Development only.** No AWS resources are used.

| Process | Address | Database (roles) |
|---|---|---|
| Cell API (`apps/api`) | http://127.0.0.1:3000 | `hos_dev` (hos_api, hos_seclog_writer, …) |
| Cell worker (`apps/api`) | — | `hos_dev` (hos_worker, hos_relay, hos_monitor) |
| Hotel web app (`apps/web`) | http://127.0.0.1:5173 | via the cell API |
| Control Plane API (`apps/control-plane`) | http://127.0.0.1:4000 | `hos_cp` (hos_cp_app) |
| Control Plane web app (`apps/control-plane-web`) | http://127.0.0.1:5174 | via the Control Plane API |
| Development identity issuer (`tools/dev-identity`) | http://127.0.0.1:4100 | — |

Both web apps sign in with the OAuth 2.0 authorization code flow and PKCE. Locally, `tools/dev-identity`
plays the provider: it signs real ES256 tokens for any user name, so the APIs verify them like a
provider's tokens (for Cognito, set `VITE_OIDC_PROVIDER=cognito`, `VITE_COGNITO_DOMAIN`, `VITE_OIDC_CLIENT_ID`). It refuses to run in production and
listens on 127.0.0.1 only.

## One-time setup

Prerequisite: a throwaway PostgreSQL 18 cluster whose administrator can connect without a password
(the setup below assumes `postgres://pgadmin@127.0.0.1:55433`).

```powershell
pnpm install
node tools/local/setup.mjs --pg postgres://pgadmin@127.0.0.1:55433   # keys in .local/, writes the two .env files
pnpm build
# Cell database: roles, schema, migrations
$env:NODE_ENV='development'; $env:HOS_DB_ADMIN_URL='postgres://pgadmin@127.0.0.1:55433/hos_dev'
cd apps/api; node dist/kernel/database/migration/cli.js bootstrap
$env:HOS_DB_MIGRATOR_URL='postgres://hos_migrator@127.0.0.1:55433/hos_dev'; node dist/kernel/database/migration/cli.js migrate; cd ../..
# Control Plane database, and the first operator (all permissions)
cd apps/control-plane
Add-Content .env "CP_ADMIN_URL=postgres://pgadmin@127.0.0.1:55433/postgres`nCP_MIGRATOR_URL=postgres://hos_cp_owner@127.0.0.1:55433/hos_cp"
pnpm run db:setup:local
pnpm run grant:local -- leptron.admin "Leptron Local Admin"
cd ../..
```

The `hos_dev` database must exist before bootstrap; create it once as the administrator if needed
(`CREATE DATABASE hos_dev`).

## Start and stop

```powershell
powershell -ExecutionPolicy Bypass -File tools/local/start-all.ps1   # logs in .local/logs
powershell -ExecutionPolicy Bypass -File tools/local/stop-all.ps1
```

## Use

1. Open http://127.0.0.1:5174, choose **Sign in**, and sign in as `leptron.admin` on the local
   identity service's page (keep "Second factor completed" ticked: the Control Plane requires MFA).
2. Create an organization. The cell provisions it and returns a one-time invitation link for the
   first administrator. The Control Plane does not store the link.
3. Open the organization and provision a property with its configuration. You can then change its
   status or configuration.
4. Open the invitation link (http://127.0.0.1:5173/...), choose **Sign in**, sign in as any new user
   name and accept the invitation. The hotel app then shows the organization, its properties and the effective
   configuration, all read from the cell database.

`node tools/local/demo-workflow.mjs` runs the same workflow through the two web apps' proxies.

`node tools/local/seed-hotel.mjs <hotel admin user name>` loads test data into that user's first property
(room types, rooms, rates, guests, reservations) through the public API.

`node tools/local/browser-check.mjs` drives both web apps in a headless Chromium-family browser
(Chrome, Chromium or Edge from their standard locations, or `HOS_BROWSER`): PKCE sign-in, no token in
browser storage, operator re-prompt, MFA refusal, sign-out, hotel workspace, silent re-sign-in, then the hotel journey: front desk, availability,
booking, room assignment, check-in, check-out and the guest's stay history. It
provisions its own organization and exits non-zero on any failure (screenshots in `.local/browser-check/`).

`start-all.ps1` refuses to start while any of the stack's ports is in use; `stop-all.ps1` stops the
recorded processes and any leftover stack process still holding a stack port.
