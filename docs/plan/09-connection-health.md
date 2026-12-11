# 09 Connection wizard and health page

**Needs:** 01, 08. **Goal:** a non-technical owner connects a number in 15 minutes, and sees in plain words what's wrong when it breaks.

## Build

1. `GET /api/channels/:id/health` (admins), cached 60 s. Each check returns `{id, state: 'ok'|'warn'|'fail'|'unknown', title, fix}`:

| Check | How |
| --- | --- |
| Token works, its expiry and permissions | Graph `debug_token`, needing `whatsapp_business_messaging` and `whatsapp_business_management` |
| Number status, quality, limit | `GET /{phoneNumberId}?fields=verified_name,quality_rating,status,throughput,messaging_limit_tier` (confirm the names in Meta's current docs) |
| Our app is subscribed to the account | `GET /{wabaId}/subscribed_apps`. Fix button: `POST` the same path |
| Webhook received lately | Migration `channels.last_webhook_at`, set on each verified webhook |
| Failed webhook events | Count from task 01's table |
| Public address | `TT_PUBLIC_URL` is https and not a private host |
| Templates | Counts by status |

2. Wizard in Settings → Channels, resumable: IDs and token (checked live before saving) → webhook URL and verify token with copy buttons, waiting for Meta's verification → subscribe → sync templates → send a test to the owner's phone → health page. Say what each value is and where Meta shows it.
3. `send()` failures with codes 190 (token), 131031 (locked), 368 (policy) and 131042 (payment) set `channels.alert`: a red banner for admins that clears on the next successful send.
4. Meta error codes to plain words in `server/src/meta-errors.ts`, used in the failed bubble. Unknown codes show Meta's own text.
5. Simulator: a "break it" menu that makes the next send fail with a chosen code.

## Tests

Each check with mocked Graph replies, including Graph being down (`unknown`, not `fail`); the token never appears in a response or log; agents get 403; the banner appears and clears.
