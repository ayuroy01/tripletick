# 06 Hidden fields that stay hidden

**Now:** `viewMessage` hides sensitive form answers and card numbers, but the same text gets out elsewhere.

## Build

1. Form submissions: `last_preview` is `📋 Form submitted`, not the answers. Migration: fix existing rows with `UPDATE conversations SET last_preview='📋 Form submitted' WHERE last_preview LIKE '📋 Form submitted%'`.
2. Export `redactFor(user, message)` from a new `server/src/privacy.ts` holding the masking helpers now in `routes.ts`. Both `viewMessage` and the AI routes use it.
3. Search for agents: skip form messages (`payload` has `answers`), and for masked agents reject message search when the query contains 4 or more digits in total (return no message hits; name search still works).
4. AI summary and magic replies: pass `redactFor` output to the model. A stored summary may have been made by someone with more access, so don't store it any more: return it, and clear existing ones in the migration.
5. `GET /api/settings` for non-admins returns only `workspace_name, fun_mode, sla_minutes, working_hours`. Check what `Settings.tsx` needs for managers first and include that.
6. `{{field}}` in bot messages and templates can copy a sensitive field into a chat. Show a warning in the bot editor and template form when one is used. Don't block it.

## Tests

For an agent with `sensitive_fields: ['address']`: the address isn't in the chat list, the chat, search, summary input or magic-reply input. An admin still sees it. A masked agent searching card digits gets no hits; an admin gets one.
