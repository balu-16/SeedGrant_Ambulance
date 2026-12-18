# Edge-AI Traffic Backend (FastAPI + Supabase Postgres)

Central API for ambulance priority. Pis do YOLO/edge decisions locally; backend coordinates.

Data layer: **SQLAlchemy 2.0 async ORM** over `asyncpg` — one `AsyncSession` per request via a
FastAPI dependency, declarative models in `app/models/` (20 tables + `alembic_version`, UUID PKs, JSONB payloads),
schema managed by Alembic (sync `psycopg` URL). The test suite runs on in-memory SQLite, so
`pytest` needs no live database.

## Setup — paste keys, zero errors

```bash
cd server
uv venv
source .venv/bin/activate   # venv has no pip; installs via uv pip (see below)
uv sync
cp .env.example .env   # replace every PASTE_* (see below)
python scripts/check_env.py   # preflight: fails with per-var guidance
alembic upgrade head
python -m app.db.seed
python -m pytest
python main.py                # serve on 0.0.0.0:8000 (flags: --port, --reload)
```

Local Postgres without Supabase: `docker compose up -d db` from the repo root, then set
`DATABASE_URL=postgresql+asyncpg://postgres:postgres@localhost:5432/trafficdb` and the
matching `SYNC_DATABASE_URL` in `.env`.

Run the live end-to-end check against real Supabase (needs DB access):
```bash
python scripts/live_test.py --base http://localhost:8000
```

Seed: Benz Circle Vijayawada `16.5058, 80.6520`, driver `driver@demo.io / Demo123!`,
admin `admin@demo.io / Admin123!`, ambulance `AP39-0001`, device `PI-BENZ-01`.

## Keys to paste (where to get each)

| Var | Source |
|---|---|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Supabase dashboard → Settings → API |
| `DATABASE_URL` | Supabase pooler asyncpg URL `:6543 ?ssl=require` |
| `SYNC_DATABASE_URL` | Supabase direct URI `:5432` (Database → Connect) |
| `JWT_SECRET` | `openssl rand -hex 32` (≥32 chars) |
| `MQTT_*` + `MQTT_PROVIDER=real` | EMQX/HiveMQ cluster connection info (`ENVIRONMENT=prod` refuses to boot with `MQTT_PROVIDER=mock`) |
| Tuning (optional) | `GPS_MAX_AGE_SECONDS`, `MAX_COMMAND_RETRIES`, `SWEEP_MIN_INTERVAL_SECONDS`, `DATA_RETENTION_DAYS`, `RATE_LIMIT_ENABLED`, `RATE_LIMIT_AUTH_PER_MINUTE`, `TRUST_PROXY_HEADERS`, `MQTT_OUTBOX_MAX`, `MQTT_RECONNECT_MAX_DELAY_SECONDS`, `JWT_ISSUER`, `JWT_AUDIENCE` |

Providers default to `mock` so everything boots/tests without keys.

## Driver mobile flow (Expo app in `../client`)

```
POST /api/v1/auth/login {email, password} → {access_token, refresh_token, user}
→ app asks OS notification permission (expo-notifications)
→ POST /api/v1/push/register {player_id, expo_push_token, device_type}  (Bearer access token)
→ Start Emergency → backend pushes to stored player_ids
→ POST /api/v1/auth/logout  (revokes refresh tokens)
```

Public `POST /auth/register` always creates a DRIVER account — admins exist via the
seed only. Refresh tokens rotate on every refresh; a rotated token is rejected.

## APIs (`/api/v1`)

- `POST /auth/register|login|refresh|logout|change-password`, `GET /auth/me`,
  `GET|PATCH /auth/profile` (driver profile)
- `POST|GET|DELETE /push/*` (push-token register/list/remove)
- `POST /ambulances`, `GET /ambulances`, `GET /ambulances/mine`, `GET|PATCH /ambulances/{id}`
- `POST /junctions`, `GET /junctions`, `GET /junctions/{id}`, `POST /junctions/{id}/override`
- `GET /hospitals`, `GET /hospitals/{id}` (destination picker — read-only; HOSPITAL users are scoped to their own hospital)
- `POST /admin/devices/register` (returns api_key once), `POST /admin/devices/{id}/rotate-key`
- `POST /devices/heartbeat|telemetry` (`X-Device-Api-Key`)
- `GET /junctions/{id}/state`, `GET /telemetry?junction_id&limit&offset`
- `POST /emergencies/start`, `POST /emergencies/{id}/gps`, `GET /emergencies/current`,
  `POST /emergencies/{id}/stop|cancel|heartbeat|patient`, `GET /emergencies/{id}/timeline`,
  `GET /emergencies/history`
- `GET /commands/pending?junction_id`, `POST /commands/{id}/ack`, `GET /commands/admin/list`
- `POST /admin/sweep`, `GET /admin/config-check`, `GET /admin/mqtt/health`,
  `GET /admin/devices/status`, `GET /admin/emergencies`, `GET /admin/fleet/drivers`,
  `GET|POST /admin/users`, `PATCH /admin/users/{id}`, `POST /admin/users/{id}/password-reset`,
  `GET|POST /admin/hospitals`, `PATCH /admin/hospitals/{id}`, `GET /admin/live`,
  `GET /admin/alerts`, `GET /admin/analytics/overview`, `GET /admin/audit`
- `POST|GET /vision/detections` (Pi-side inference ingest + portal listing; the server runs no model)
- `GET /health`, `GET /ready` (503 when DB down)

## Portal sessions (dashboard auth)

Portal roles (ADMIN/HOSPITAL/POLICE) sign in through `POST /portal-auth/login`
— driver accounts are rejected there. The server keeps a `portal_sessions`
row per login (SHA-256 hashed opaque refresh token + CSRF token hash), the
browser holds only an HttpOnly `portal_rt` cookie (production:
`SameSite=None; Secure` — the Vercel portal and this API are different
sites, so Lax would withhold the cookie from the cross-site refresh POST;
loopback dev keeps `SameSite=Lax` without `Secure`) plus a readable `portal_csrf` cookie, and refresh/logout
must send `X-CSRF-Token` and a same-origin `Origin` (validated against
`CORS_ORIGINS`). Access tokens are short-lived JWTs (~15 min,
`PORTAL_ACCESS_TOKEN_MINUTES`) carrying a `sid` claim checked against session
revocation, so logout, password change/reset and account disable take effect
immediately. The driver `/auth/*` contract is unchanged — no cookies, no sid.

## Isolated demo / simulator (no live data, no hardware)

```bash
server/scripts/run_demo.sh        # docker compose db-demo (:5433) → alembic → seed → uvicorn on 127.0.0.1:8000
.venv/bin/python -m scripts.simulator --seed-only    # just (re)seed demo data
.venv/bin/python -m scripts.simulator                # full scripted journey (add --skip-long-waits to skip 5-min waits)
```

The journey drives the whole lifecycle against the running demo backend:
emergency start → GPS walk-in → PRIORITY_REQUEST → device poll + ack → HOLD
(release published, pending until acked) → REISSUE (attempt 2) →
FORCE_RELEASE → TTL expiry → inactivity timeout → device-offline — printing
PASS/FAIL per step, exit 1 on failure. Demo accounts:
`admin@demo.io/Admin123!`, `hospital@demo.io/Hospital123!`,
`police@demo.io/Police123!`, `driver@demo.io/Demo123!` (junction "Demo
Junction", ambulance DEMO-101; the device api key is printed once per seed).

Fail-closed gating: the backend refuses to boot with `DEMO_MODE=1` unless
`ENVIRONMENT=dev`, `MQTT_PROVIDER=mock` and both DB URLs point at a localhost
`*demo*` database; in demo mode `server/.env` is ignored entirely
(`get_settings` uses `_env_file=None`). The simulator re-validates the same
gates before seeding or sending anything and never touches push services.

## MQTT publisher authentication (M20)

Inbound MQTT telemetry/heartbeat/emergency messages must be HMAC-signed by
the topic-bound junction's device: `_sig = HMAC-SHA256(key, "topic|kind|" +
canonical_json(payload without _sig))` where `key` is the hex
`sha256(device_api_key)` the server stores as `api_key_hash`, and canonical
JSON is sorted-keys/compact-separators. Unsigned messages, identity-omitting
messages, and wrongly-signed messages (including asserting another device's
identity) are rejected wholesale; `_sig` is stripped before storage.
Reference signer: `raspberryPi/src/cloud.py: sign_mqtt_payload` (the Pi's own
telemetry/heartbeat travel over HTTP with `X-Device-Api-Key` instead).
Defense-in-depth at the broker is still required in production: provision
per-device EMQX usernames whose ACLs allow publishing only to their own
`junction/{id}/telemetry|heartbeat` topics and subscribing only to their own
`junction/{id}/command` topic. The signature check authenticates the
payload; the ACLs limit what a stolen credential can reach.

## Migrations (0011–0016)

- `0011_portal_sessions` — server-side dashboard sessions.
- `0012_owner_hospital` — `emergency_sessions.owner_hospital_id` ownership
  snapshot (nullable; NO backfill — old records stay admin-only until the
  admin review action `PATCH /admin/emergencies/{id}/hospital-ownership`).
- `0013_command_deliveries` — per-attempt delivery rows persisted in the same
  transaction as the command state change, before the MQTT publish; adds
  `emergency_commands.junction_seq`.
- `0014_role_varchar_compat` — forward fix for 0009: `users.role` back to
  VARCHAR(16) + CHECK constraint (the portal_role_lc ENUM broke every ORM
  INSERT on Postgres; the live Supabase DB never applied 0009 so it never
  surfaced there). `alembic downgrade` reverses it.
- `0015_model_drift_parity` — model↔migration drift parity (nullable +
  index/constraint names); on live DBs backfill legacy NULLs first.
- `0016_enable_rls_public` — enables row-level security on every public
  table with no permissive policies (deny-by-default for anon/authenticated
  PostgREST roles; the backend's direct-Postgres owner connection is
  unaffected). PostgreSQL-only.

Verify on a fresh DB and an upgraded-from-0010 DB before deploying:

```bash
alembic upgrade head   # fresh DB
alembic downgrade 0010_composite_index_parity && alembic upgrade head
```

## Tests

```bash
.venv/bin/python -m pytest          # 229 tests, hermetic SQLite + mock MQTT (no live services)
.venv/bin/ruff check app scripts tests
```

New suites: `test_portal_auth` (cookie/CSRF/origin/rotation/revocation),
`test_ownership` (snapshot, transfer guard, review action),
`test_emergency_filters_export` (filters, CSV escaping),
`test_command_lifecycle` (hold/reissue/force-release, idempotent acks,
stale attempts), `test_simulator_gating` (fail-closed demo gates).

## Known limitations

- A command acknowledgement proves the junction device RECEIVED the command —
  never that a physical signal changed. Manual controls are enabled only for
  the isolated demo (`DEMO_MODE=1`); real-device enablement is a separate
  hardware-validation effort.
- Alerts are a derived in-portal feed (no email/SMS/push advertisement).
- Pi camera/telemetry publishing is not wired into `raspberryPi/src/main.py`
  (no physical hardware in this phase); the simulator produces telemetry
  instead.

## Ola Maps (server-side relay, no client keys)

All clients fetch maps through FastAPI; the Ola API key never leaves the server.
Endpoints (registered under `/api/v1/maps`):

- `POST /api/v1/maps/directions` — `DRIVER` only. Body `{origin,destination}` WGS84.
  Provider: `POST https://api.olamaps.io/routing/v1/directions`
  (`mode=driving, overview=full, steps=false, alternatives=false`, server-side
  `api_key` + `X-Request-Id`). Returns `{polyline:[{latitude,longitude}], distance_m, duration_s}`
  (leg-sum, decoded overview polyline). Documented no-route
  (`{"success":true,"data":null}`) normalises to an empty-polyline success.
- `GET /api/v1/maps/style` — `ADMIN|HOSPITAL|POLICE|DRIVER`. Returns
  `{style, asset_token, expires_at}` with `Cache-Control: no-store`. The style
  is the published `default-light-standard` document fetched server-side;
  source/tile/font/sprite URLs and nested TileJSON `tiles` templates are
  rewritten to `/api/v1/maps/assets/...` (placeholders `{z}/{x}/{y}` and
  sprite suffixes preserved). `asset_token` is a 5-minute JWT
  (`type=map-assets`, `sub=user_id`) minted via `app/core/security.py`.
- `GET /api/v1/maps/assets/{resource_path:path}` — requires the scoped
  `map-assets` token (wrong type or invalid → `401`).

Validation: finite `lat∈[-90,90]`, `lng∈[-180,180]`, rejects `(0,0)`;
`422 VALIDATION_ERROR` carries the field + error type only — coordinate
values are never echoed in the body or logs. Provider outcomes map to
`503 MAPS_UNAVAILABLE` (disabled, quota, timeout, rejection, invalid shape)
with a short UI message; local overload maps to `429 RATE_LIMITED`.

Reliability (maps layer, in-process):

- Directions: 3 s total deadline (including retry); one retry on transport
  failure or upstream `5xx`; `429` is not retried and honours `Retry-After`.
- Style / assets: 5 s total deadline (including retry), one retry on `5xx`.
- Per-user rolling windows (sliding, 60 s): **6 directions / minute**,
  **12 style requests / minute** (keyed by user id, in-process).
- In-flight upstream asset requests capped at **8 per process** (separate
  budget from directions/style; overflow → `503 MAPS_UNAVAILABLE`).

Privacy: `httpx`/`httpcore` URL logging is suppressed (queries contain the key
and precise coordinates); logs carry only `operation, elapsed_ms, outcome,
request_id`; provider bodies, credentials, bearer tokens and location data are
never placed in errors or diagnostics.

Configuration: `OLA_MAPS_ENABLED=false` by default. Missing key or disabled
mode returns `503 MAPS_UNAVAILABLE` without a startup crash — core endpoints
still serve. When enabled, set `OLA_MAPS_API_KEY` in `server/.env` (ignored);
`OLA_MAPS_PROJECT_ID / OLA_MAPS_CLIENT_ID / OLA_MAPS_CLIENT_SECRET` are stored
but not needed for this key-only relay.

## Admin portal hosting

The portal deploys standalone on Vercel (see `../admin/README.md`) and calls
this API cross-origin via `VITE_API_URL`, so keep `CORS_ORIGINS` in sync with
the Vercel URL (the allowlist also gates the portal-refresh Origin check).
`../admin/vercel.json` carries a same-origin `/api/*` rewrite fallback, but
the canonical production path is the cross-origin `VITE_API_URL` call above
with the `SameSite=None; Secure` portal cookies. The Render image contains only the backend; the
portal is not served from FastAPI.
