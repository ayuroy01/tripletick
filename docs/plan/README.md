# Build plan

Written 11 December 2026 from commit `4b09295`. One file per task. Each **Sonnet** task has its design decided, so building it needs no planning. **Opus** tasks need a design first.

To start: open a fresh session with `claude --model sonnet` and say **"Do the next task in docs/plan."** Use a new session per task; a long session costs more per message.

| # | Task | Model | Size | Status |
| --- | --- | --- | --- | --- |
| | **Stage 1: stop losing and duplicating messages** | | | |
| 01 | [Reliable webhook intake](01-webhook-intake.md) | Sonnet | M | done (draft PR) |
| 02 | [Customers with WhatsApp usernames](02-usernames.md) | Sonnet | L | done (draft PR) |
| 03 | [Voice notes, video, reactions and replies](03-message-types.md) | Sonnet | L | done (draft PR) |
| 04 | [Broadcasts that never double-send](04-broadcasts.md) | Sonnet | M | done (draft PR) |
| 05 | [Bots and people not talking over each other](05-bot-handoff.md) | Sonnet | S | done (draft PR) |
| 06 | [Hidden fields that stay hidden](06-privacy.md) | Sonnet | S | done (draft PR) |
| 07 | [Safe to deploy](07-deploy-safety.md) | Sonnet | M | done (draft PR) |
| | **Stage 2: go live on one real number** | | | |
| 08 | [Full template support](08-templates.md) | Sonnet | M | done (draft PR) |
| 09 | [Connection wizard and health page](09-connection-health.md) | Sonnet | M | done (draft PR) |
| 10 | [Live test on a real number](10-live-test.md) | Owner + Sonnet | M | todo |
| | **Stage 3: match DoubleTick** | | | |
| 11 | [Teamwork in the inbox](11-teamwork.md) | Sonnet | L | todo |
| 12 | [Bot builder upgrade](12-bots.md) | Sonnet | L | todo |
| 13 | [Catalogue and orders](13-commerce.md) | Sonnet | L | todo |
| 14 | [Better AI agent](14-ai-agent.md) | Sonnet | L | todo |
| 15 | [Switch from DoubleTick, and Google Sheets](15-switching.md) | Sonnet | M | todo |
| 16 | [Two-step login and sessions](16-accounts.md) | Sonnet | M | todo |
| | **Stage 4: beat it** (design not written yet) | | | |
| 17 | Call recording and transcripts, then AI voice agents | Opus | XL | todo |
| 18 | Instagram and web chat channels | Opus | L | todo |
| 19 | Payments, starting with India | Opus | M | todo |
| 20 | Android and iPhone store apps | Opus | L | todo |
| 21 | Analytics with CSAT, costs and revenue | Opus | M | todo |
| 22 | Hindi and other languages, accessibility | Opus | M | todo |

## Where Triple Tick stands against DoubleTick

DoubleTick's side comes from its [pricing](https://www.doubletick.io/pricing) and feature pages, read on 11 December 2026. "Built" means the code exists and passes tests. Nothing has been tried on a real WhatsApp number.

**Built (14):** multi-number inbox · roles and team hierarchy · notes, tags, quick replies and saved views · scheduled broadcasts · segments · retargeting and funnels · bot builder · number masking · SLA tracking · audit log · click-to-WhatsApp ad tracking · API and webhooks · embeddable chat · working hours and auto-assignment

**Partly built (6)**

| Feature | What's missing | Task |
| --- | --- | --- |
| AI agent | One agent; DoubleTick sells up to 50 | 14 |
| WhatsApp calling | Recording and transcripts | 17 |
| WhatsApp Flows forms | Forms must be built in Meta's own tool first | later |
| Templates | Text only, and automatic approval updates are rejected | 01, 08 |
| Integrations | Google Sheets, WooCommerce, Bitrix, LeadSquared, IndiaMart | 15, later |
| Analytics | Custom date ranges and reports, costs | 21 |

**Missing (10):** voice notes, video and reactions (03) · scheduled one-to-one messages (11) · mentions and collaborators (11) · catalogue and orders (13) · payments (19) · AI voice agents (17) · Instagram and web chat (18) · store apps (20) · WhatsApp groups (later) · single sign-on (later)

**Ahead already:** free with no seat limit, self-hosted data, the Simulator, ten themes, the third-tick metric. DoubleTick's Pro + AI plan is ₹92,400 a year plus GST.

## Bugs found on 11 December 2026

None of these are in `docs/AUDIT.md`, or they were listed there without a fix. *Probed* means reproduced by running the app; *read* means found in the code.

| Bug | How known | Task |
| --- | --- | --- |
| A message from a customer who hides their number behind a username returns an error, and every message in the same delivery is lost with it | Probed | 02 |
| Voice notes and videos arrive as empty bubbles | Probed | 03 |
| Meta's template approval notices are rejected | Probed | 01 |
| If the server dies mid-broadcast, the customer being sent to gets the message twice | Probed (simulated) | 04 |
| The AI answers after an agent has replied, when the chat is unassigned | Probed | 05 |
| A bot waits for a reply to a message that failed to send | Probed | 05 |
| A "hidden" field in a form answer shows in the chat list | Probed | 06 |
| The webhook waits for bots and AI before answering Meta, so slow AI causes retries | Read | 01 |
| A Meta rate limit permanently fails those broadcast recipients | Read | 04 |
| `docker-compose.yml` doesn't pass `TT_SECRET_KEY`, so the key sits beside the database | Read | 07 |
| Whoever opens a new install first becomes its admin | Read | 07 |
| The inbox shows at most 200 chats, with no way to reach older ones | Read | 11 |
