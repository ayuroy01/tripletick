# 08 Full template support

**Needs:** 01, 03. **Now:** body text with numbered placeholders only. Image headers, and links or headers with variables, break at send time. Sync sets every variable to `name`, ignores category changes and stops at 200 templates.

## Build

1. Migration on `templates`: `components TEXT NOT NULL DEFAULT '[]'` (Meta's array, the source of truth for synced templates), `mapping TEXT NOT NULL DEFAULT '{}'`, `header_media TEXT`, `quality TEXT`.
2. `mapping` is keyed by place: `{"body.1": {"field": "first_name", "fallback": "there"}, "header.1": ..., "button.0": ...}`. A `field` is a built-in (`name, first_name, phone, email`) or a custom field; or use `{"value": "fixed text"}`. Support Meta's named placeholders (`parameter_format: NAMED`, keys like `body.order_id`). An empty `mapping` falls back to `variables`.
3. Widen the `Outbound` template to `components: unknown[]`, built by `buildTemplateComponents(template, contact)` in a new `server/src/templates.ts`: header text, header image/video/document by media id, body, URL button suffix, quick-reply payload, copy code. An empty value with no fallback blocks the send with code `template_value_missing`, naming the placeholder.
4. Header media: upload at send, cache Meta's media id for 20 days in `media_cache(file, channel_id, external_id, expires_at, PRIMARY KEY(file, channel_id))`.
5. Sync: follow `paging.next` on graph.facebook.com only; update everything including category and components; keep `mapping`. Templates gone from Meta become status `DELETED`. `PAUSED` and `DISABLED` can't be sent.
6. Submit: header types (media needs a sample uploaded with Meta's resumable upload API, which needs the app id, a new optional channel field `appId`), buttons (quick reply, URL, phone), and real sample values from the form.
7. Form: live phone preview, a field picker per placeholder, Meta's rejection reason on failure. The broadcast preview (task 04) renders the template for 3 real recipients and counts people with missing values.

## Tests

Payload for each header and button type checked against [Meta's examples](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages); fallback used; missing value blocked; old templates with `variables` send exactly as before; sync keeps mapping and refuses a paging link to another host; a paused template can't be broadcast.
