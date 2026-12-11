# 04 Broadcasts that never double-send

**Now** (`server/src/broadcasts.ts`): the recipient row is marked only after the send, so a crash resends. Any error, including "slow down", fails that customer for good. Sends run inside the scheduler tick, so a slow broadcast delays reminders and SLA alerts.

## Decisions

- **At most once.** If we can't tell whether a message went out, mark it `unknown` and don't resend. A missing promotion beats a duplicate one.
- Broadcasts get their own loop, separate from `tick()`.

## Build

1. `broadcast_recipients.state` gains `sending` and `unknown`. Migration: add `attempts INTEGER NOT NULL DEFAULT 0` and `next_at INTEGER NOT NULL DEFAULT 0`.
2. Per recipient: `UPDATE ... SET state='sending' WHERE id=? AND state='pending'`, go on only if a row changed. Re-check consent **and the broadcast's status**, then send.
3. Startup: `sending` rows become `unknown`.
4. `whatsapp.ts` `call()` errors carry `code`, `status` and `retryAfter`. `send()` keeps returning an id on failure, and also stores the code: migration `messages.error_code TEXT`.
   - Retry (codes 4, 80007, 130429, 131056; HTTP 429): back to `pending`, `next_at` = `retryAfter` or 30 s × 2^attempts, 5 attempts, and pause the whole broadcast until then.
   - Network timeout or HTTP 5xx: `unknown`.
   - Everything else: `failed`, with Meta's message.
   - Each failed attempt leaves a failed bubble in the chat; delete it when the recipient goes back to `pending`.
5. Send up to 5 at once, still limited by `broadcast_rate_per_tick`.
6. `POST /api/broadcasts/:id/pause` and `/resume` (status `paused`). Cancel also works when paused.
7. `broadcastStats` in one grouped query for the list. Show `unknown` as "Couldn't confirm".
8. `scheduler.ts`: wrap each job in its own try/catch. Move `tickBroadcasts` and `tickConnectors` to separate non-overlapping loops. `tick()` must still run everything, awaited, for existing tests.
9. Campaigns page: Pause and Resume buttons, and an estimate before sending: "N people will get this, M skipped (reasons)". New route `POST /api/broadcasts/preview`.

## Tests

Crash after sending doesn't resend; rate limit then success gives one delivered message and no failed bubble; timeout gives `unknown` and no resend; STOP mid-broadcast is respected; pause halts and resume finishes; a throwing reminder job doesn't stop SLA alerts; preview numbers match the launch.
