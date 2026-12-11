# 16 Two-step login and sessions

## Build

1. **Two-step login** (TOTP, RFC 6238, `node:crypto`, no dependency): `users.totp_secret` sealed, `users.totp_last_step` so a code can't be reused, ±1 step, 10 one-time recovery codes stored hashed. Setup shows a QR (`qrcode` is already installed) and needs a correct code to turn on. Login with it on returns `{needsCode, ticket}`: a 5-minute single-use ticket, not a session. 5 wrong codes void the ticket. Admin setting "Everyone must use two-step login". Server command `npm run reset-2fa -- <email>` for a locked-out owner.
2. **Sessions page:** migration adds `created_at, last_seen_at, user_agent` and a random `id` to `sessions`. List and end sessions. Update `last_seen_at` at most every 5 minutes. Ending a session closes its live-event stream.
3. **Passwords:** change your own (needs the current one; ends other sessions). An admin can make a one-time reset link (hashed token, 1 hour), because self-hosted installs may have no email.
4. **Keeping data:** settings to delete media after N days (default never), export one contact as JSON, and erase one contact completely (messages, media files, form answers, calls), leaving an audit entry without personal details. Broadcast totals must stay right.

## Tests
A reused code is refused; a ticket can't call other routes; recovery codes work once; ending a session stops its event stream; a reset link works once; erasing removes files from disk; API keys are unaffected by two-step login.
