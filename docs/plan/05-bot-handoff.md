# 05 Bots and people not talking over each other

**Now:** when an agent replies in an unassigned chat, `stopBots` ends the current bot, but `onInbound` sees no assignee and starts another bot or the AI on the next message. Separately, a bot whose message failed still waits for an answer.

## Build

1. Migration: `conversations.human_until INTEGER`. A send with `opts.userId` set (an agent, or a person's API key) sets it to now + 12 hours (constant `HUMAN_HOLD_MS`). Shopify's order messages use `via: 'api'` with no user, so they must not pause the bot. Resolving the chat clears it.
2. `send()` with `via: 'agent'` and no assignee: assign the chat to that person through `assign()`. API sends don't assign.
3. `onInbound`: return early if `assignee_id` is set **or** `human_until > now`, before starting any bot, AI reply, away message or auto-assign. Check the waiting bot first, as now; `stopBots` has already ended it if a person stepped in.
4. `stopBots` also ends `running` runs. In `walk()`, re-read the run's status before each node **and after each await** (AI answers take seconds). Stop quietly if it isn't `running`.
5. `sendOrThrow()` in `bots.ts`: call `send()`, and throw if the message's status is `failed`. `guarded` already logs it and ends the run. Also hand the chat to a person: `pickAgent()`, `assign()`, `restartSla()`. Guard against `assign()` ending an already failed run.
6. The global AI reply in `onInbound`: check `human_until` and the assignee again after the answer arrives, before sending.
7. Inbox: a "Bot paused, you're handling this" chip with a **Let the bot take over** button, calling `POST /api/conversations/:id/release` (clears `human_until`, unassigns; agents only for their own chats).

## Tests

Agent replies in an unassigned chat, customer writes again: no bot or AI answer, chat assigned to the agent. Agent replies while the AI is thinking: AI answer dropped. Failed bot send: run `failed`, chat assigned, nothing waiting. Release: bots answer again. Resolve, then a new message: bots answer again. API-key send: held, not assigned. Shopify order message: not held.
