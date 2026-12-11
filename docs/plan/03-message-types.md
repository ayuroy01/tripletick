# 03 Voice notes, video, reactions and replies

**Goal:** everything a customer can send shows up properly. **Needs:** 01.

## Incoming

| Type | Store as |
| --- | --- |
| audio, video, sticker | `kind: 'media'` with the file. `payload.voice = true` for voice notes |
| document | `kind: 'media'`, any file type, always downloaded as an attachment |
| location | `kind: 'location'`, payload `{lat, lng, name, address}`, body `📍 name or address` |
| contacts | `kind: 'contacts'`, payload `[{name, phones}]`, body `👤 name` |
| reaction | Not a message. Set `payload.reactions.customer = emoji` on the message with that external id (same channel); an empty emoji removes it. No unread, no bot, no SLA change. It **does** refresh `last_inbound_at` |
| reply (`context.id`) | Find that message in the same conversation; set `payload.replyTo = {id, preview}` |
| anything else | As today: `[unsupported X message]` |

- A failed media download throws, so task 01 retries it. After the last attempt, store the message as `[media could not be downloaded]` so it isn't lost.
- Empty-body previews: `🎤 Voice message`, `🎬 Video`, `Sticker`, `📎 filename`.
- Bots: a voice note has empty text. A waiting question keeps waiting; keyword triggers don't fire.
- `viewMessage`: mask phone numbers in `contacts` payloads for masked agents.

## Files (`media.ts`)

- Detect the type from the first bytes for png, jpg, webp, gif, pdf, ogg, mp4/m4a (`ftyp`), mp3, aac and amr. Uploads whose bytes don't match the declared type: 415. Inbound mismatches are kept as `.bin`.
- Serve png, jpg, webp, audio and video inline; everything else as `application/octet-stream` plus `attachment`. Never serve HTML or SVG inline. Support single HTTP `Range` requests: Safari won't play audio without them.
- Inbound limit 100 MB. Check `meta.file_size` before downloading, and stop the stream past the limit.
- `GET /api/media/:file`: check that the caller can see a conversation containing that file, or uploaded it. Migration: `media(file TEXT PRIMARY KEY, mime TEXT, name TEXT, size INTEGER, user_id INTEGER, created_at INTEGER)`. Files with no row and no message: admins only.

## Outgoing

- Attach also accepts ogg, mp3, m4a and mp4, up to 16 MB; documents up to 25 MB. Raise the body limit on the upload route only (base64 adds a third).
- `toCloudPayload`: `audio` (no caption) and `video`.
- Record button: `MediaRecorder` with `audio/ogg;codecs=opus`, else `audio/mp4`. Hide it where neither is supported.
- `POST /api/conversations/:id/messages` accepts `replyTo`; send it as `context: { message_id }`. Refuse ids from another conversation.
- `POST /api/messages/:id/reaction` `{emoji}`: sends a reaction, stores `payload.reactions.agent`, doesn't create a message. It must pass the window and visibility checks, so add a `sendReaction()` beside `send()` that shares them.
- Opening a chat marks the latest inbound message read on WhatsApp. Failures are ignored.

## Screen

`Inbox.tsx` `Bubble`: `<audio controls>`, `<video controls preload="metadata">`, map link, contact card, quoted reply above the bubble, emoji on its corner. Hover or long-press offers Reply and React (👍 ❤️ 😂 😮 🙏).
Simulator page: buttons to send a voice note, a location and a reaction.

## Tests

One per incoming row; HTML disguised as PNG is refused; Range returns 206; an agent can't fetch a file from a chat they can't see; a reaction starts no bot; a failed download ends as a visible message; `replyTo` from another chat is refused.
