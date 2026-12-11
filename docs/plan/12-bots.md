# 12 Bot builder upgrade

**Needs:** 05, 08.

## Build

1. **Draft and live.** Migration: `bots.published_graph`, `bots.published_at`, `bot_runs.graph` (snapshot). Existing bots: published = current. Runs use their own snapshot, so editing never breaks a customer mid-chat. Buttons: Save draft, Publish, Discard.
2. **Checks before publishing** (`validateGraph` in a new `server/src/bot-graph.ts`, also shown in the editor): one start; every step reachable; every branch connected or marked as an end; required values filled; loops contain a step that waits; at most 3 buttons of 20 characters, 10 list rows of 24.
3. **Test mode.** "Try it" opens a chat panel beside the canvas and runs the **draft** against a throwaway Simulator contact flagged `contacts.is_test`. Test contacts are excluded from analytics, broadcasts, exports and webhooks; HTTP steps are shown but not sent.
4. **New steps**

| Step | Notes |
| --- | --- |
| List | WhatsApp list message. Branch per row plus "anything else" |
| Image or file | Uses task 03 |
| Template | Works after the window closes, with consent |
| HTTP request | Through `netguard`, https only, 10 s limit, 64 KB reply, save chosen JSON paths to fields, branches `ok`/`error`. Secrets go in a sealed per-bot store as `{{secret.name}}`; they never appear in logs or in what editors get back |
| Wait for reply | With a time limit and a "no reply" branch |
| Split randomly | Percentages |
| Go to another bot | At most 3 deep, MAX_STEPS shared |
| Save answer with check | Email, phone, number, date; ask again up to 2 times |

5. **New triggers:** ad click (`referral`), tag added, webhook (`POST /hooks/bot/:token`; only for contacts with an open window, or when the first step is a template), and "no reply for N hours". Each contact enters a given bot at most once per 24 hours through these.
6. **Funnel view:** visits, drop-off and completion per step, for a date range.

## Tests
Publishing doesn't change a running flow; each check has a failing example; the HTTP step can't reach a private address or leak a secret; test mode sends nothing outside; the no-reply timer survives a restart; every new step works in the Simulator.
