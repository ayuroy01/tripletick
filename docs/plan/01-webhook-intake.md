# 01 Reliable webhook intake

**Goal:** Meta gets a fast 200, one bad item never loses another, and account notices are handled.

**Now:** `POST /webhooks/whatsapp` in `server/src/routes.ts` awaits media downloads, bots and AI before replying. One exception returns 500 for the whole batch. Template notices have no `metadata.phone_number_id`, so they get 401.

## Build

1. Migration: `webhook_events(id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE, sender TEXT NOT NULL, data TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, error TEXT, created_at INTEGER NOT NULL)`, plus an index on `(state, next_at)`.
2. New `server/src/webhooks.ts`. Move the webhook logic there, with `saveMedia` and `MEDIA_TYPES` in a new `server/src/media.ts` so there are no import cycles.
   - **Signature:** candidate channels are all `whatsapp_cloud` channels, enabled or not, whose `phoneNumberId` or `wabaId` appears in the payload (`entry[].id` is the WABA id). Every candidate must verify, as today. No candidate, or any failure: 401.
   - **Inline, each in its own try/catch:** statuses, calls, call statuses, template notices. These are fast, and calls can't wait.
   - **Queued:** one `webhook_events` row per inbound message. All rows in one `tx`, then reply 200, then `void drainWebhooks()`.
   - Items for a disabled channel, or for an unknown number inside a verified payload: skip, still 200.
3. `drainWebhooks()`: take due pending rows in id order; sequential per `(channel_id, sender)`, at most 8 senders at once. Mark `running`, process, then delete on success. On error: `attempts + 1`, retry after 30 s × 2^attempts, `failed` after 5. Overlapping calls share one in-flight promise, and it loops until nothing is due.
4. `recoverWebhooks()` at startup sets `running` back to `pending`. Call `drainWebhooks()` from the scheduler too, without awaiting it. Delete `failed` rows after 14 days.
5. `applyStatus` returns `false` when the message isn't known yet. The handler then retries in memory after 2 s and 10 s (`unref` the timers).
6. Handle `message_template_status_update`: update `templates.status` by `external_id` (`String(message_template_id)`) **and** a `channel_id` from the verified candidates. Extend `parseWebhook` to return these as `templates`.
7. `ai.ts`: construct the client with `timeout: 30_000, maxRetries: 1`.

## Tests (`server/test/webhooks.test.ts`)

Await `drainWebhooks()` before asserting. Existing webhook tests need that added too; change nothing else in them.

- Reply is 200 while the inbound hook is still blocked on a promise.
- Two messages where processing the first throws: the second is stored, the first is pending with one attempt.
- The same payload twice: one message, one bot run.
- A `running` row is processed after `recoverWebhooks()`.
- A blocked sender doesn't delay another sender; one sender's messages stay in order.
- Template approval with a valid signature updates the status. Another account's channel with the same template id is untouched. Bad signature: 401.
- Disabled channel with a valid signature: 200, nothing stored.
