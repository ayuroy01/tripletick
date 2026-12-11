# 02 Customers with WhatsApp usernames

**Goal:** people whose phone number Meta hides can message us, be answered, and be matched to their number later.

**Why:** since 2026 Meta identifies customers by a business-scoped user id (BSUID), and leaves out the phone number for people with a username in some cases. Our parser builds `+undefined`, which throws. Read [Meta's page](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids) first, including its changelog. If it disagrees with the field names here, follow Meta and note it in the PR.

Fields: `messages[].from_user_id`, `contacts[].user_id`, `contacts[].profile.username`, `calls[].from_user_id`. `from` and `wa_id` may be missing. To send, use `recipient: "<BSUID>"` instead of `to`.

## Decisions

- `contacts.phone` is `NOT NULL UNIQUE` and tables can't be rebuilt, so a contact without a number stores `phone = '@<BSUID>'`. Export `hasPhone(p) => p.startsWith('+')` from `messaging.ts`.
- BSUIDs go in a new table, since one person has a different BSUID per Meta business.

## Build

1. Migration: `contact_identities(bsuid TEXT PRIMARY KEY, contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE)`; `ALTER TABLE contacts ADD COLUMN username TEXT NOT NULL DEFAULT ''`.
2. `parseWebhook`: add `bsuid` and `username` to messages and calls; `from` is `''` when missing. Match names by `wa_id` or `user_id`.
3. `resolveContact({ phone, bsuid, username, name })` in `messaging.ts`, used by `receiveInbound` and `onCallEvent`: find by BSUID, else phone, else create; record the BSUID; fill an empty name. If BSUID and phone find two different contacts, `mergeContacts(keep = phone one, drop)`. If the BSUID contact's phone starts with `@` and we now learn the number, update it.
4. `mergeContacts(keep, drop)` in one `tx`:
   - Conversations: if `keep` already has one on that channel, move `messages`, `reminders`, `bot_runs`, `calls` and `conversions.conversation_id` to it, take the newer of each `last_*_at`, add up `unread`, keep `keep`'s assignee if set, then delete the empty one. Otherwise change its `contact_id`.
   - `conversions`, `broadcast_recipients`, `call_list_items`, `carts`, `contact_identities`: `UPDATE OR IGNORE`.
   - Tags: union. Fields: `keep` wins. **Consent: if either opted out, the result is opted out**, with the latest time and `opted_in = 0`. Otherwise `opted_in` is the OR.
   - Delete `drop`; audit `contacts.merge`.
5. `toCloudPayload`: when `m.to` starts with `@`, send `recipient` without the `@`, and no `to`. In `send()`, refuse AUTHENTICATION templates to such contacts with code `phone_required`.
6. Numberless contacts: skip in call lists, Shopify matching and CRM sync; allowed in broadcasts. Export writes an empty phone. `maskPhone` and the UI show `@username`, or `WhatsApp user`. `normalizePhone` must never see an `@` value.
7. System messages `user_changed_user_id` and `user_changed_number`: point the new BSUID at the same contact.
8. Simulator: an optional "hide my number" switch that sends `bsuid` and `username`.

## Tests

- A username-only message is stored and answered, and the cloud payload has `recipient` and no `to`.
- That person later arrives with BSUID and phone: one contact, all messages kept, in order.
- Merge with an opted-out side stays opted out, in both directions.
- A phone-only payload behaves exactly as before.
- A username-only incoming call creates the right contact. No contact ever has the phone `+undefined` or `+`.
- Agents with masking on never see the BSUID.
