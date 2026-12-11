# 07 Safe to deploy

## Build

1. **First-run claim.** If there are no users and not in demo mode, create a random setup code at startup, print it in the server log, keep it in memory, and require it in `POST /api/auth/setup` (timing-safe compare, throttled). `/api/auth/state` adds `needsCode`. Add the field to the setup screen. `TT_SETUP_CODE` overrides it.
2. **Compose:** pass `TT_SECRET_KEY`, `TT_ICE_SERVERS`, `TT_AI_MODEL`, `TT_TRUST_PROXY` and `TT_SETUP_CODE`. Publish on `127.0.0.1:4310`. Add a commented Caddy service for HTTPS. Document that changing the key after first start makes saved tokens unreadable.
3. **Proxy:** `TT_TRUST_PROXY` (default off) sets Fastify's `trustProxy`. Without it every visitor shares the proxy's IP.
4. **Login throttle:** as now per IP + email, plus 30 failures per IP and 20 per email in 15 minutes. Remove expired entries hourly.
5. **Health:** `GET /health/live` (always 200) and `/health/ready` (database answers and scheduler ticked in the last 60 s, else 503). No details in the body. Docker `HEALTHCHECK` on live.
6. **Shutdown:** on SIGTERM/SIGINT stop the schedulers, end open live-event streams, `app.close()`, close the database; force exit after 10 s. Dockerfile runs `node` directly, not through npm, so it gets the signal.
7. **Backups:** `npm run backup -- <folder>` uses SQLite `VACUUM INTO` plus a copy of the media folder, safe while running. It never copies `secret.key` and says so. `npm run restore -- <folder>` refuses if the data folder already has a database.
8. **Headers:** CSP `default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'self'`. Leave `frame-ancestors` out, since the embed feature needs framing; add `TT_EMBED_ORIGINS` to set it, default `'self'`, and mention it on the Tools page. HSTS when the public URL is https.
9. **Simulator:** create the channel on setup only if the admin ticks "Add a practice phone". Simulator routes are for admins and managers outside demo mode.
10. **CI:** add a job running `npm run e2e` against the demo, with Chrome installed by Playwright on Linux, and `npm audit --omit=dev --audit-level=high`.

## Tests

Setup without the code fails; per-IP and per-email throttles; ready is 503 with a closed database; backup then restore brings back a chat and a media file; CSP present and the e2e still passes (bot editor, themes, calls).
