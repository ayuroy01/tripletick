# Triple Tick

Self-hosted WhatsApp Business team inbox. Node 22.18+ (native TypeScript, no build step on the server), Fastify, built-in SQLite, React + Vite.

## Doing plan work

The build plan is in `docs/plan/README.md`. When asked for "the next task":

1. Read `docs/plan/README.md`, take the first unfinished task, and read only that task's file plus the source it names.
2. If it is marked **Opus**, stop and ask the user to switch models. Don't design it yourself.
3. Branch from the newest base (`main`, or the previous task's branch if that isn't merged yet) as `task-NN-short-name`.
4. Write the listed tests first and see them fail. Then build. Follow the decisions in the file; they are settled.
5. If the code contradicts the task file, or a decision is missing that affects security, consent or stored data, stop and ask.
6. Finish with `npm run typecheck && npm test && npm run build`. Run `npm run e2e` against `npm run demo` if the UI changed.
7. Set the task's status in `docs/plan/README.md`, commit, push, open a draft PR. Never merge. Do one task per session.

## Rules that must hold

- Every outbound message goes through `send()` in `server/src/messaging.ts`. Never call an adapter's `send` elsewhere.
- Consent, the 24-hour window and STOP can't be bypassed by any role, bot, API key or setting.
- Migrations: append to `MIGRATIONS` in `server/src/db.ts`. Never edit a shipped entry. Never rebuild or drop a table: foreign keys are on and would cascade-delete customer data.
- Live events (`events.ts`) and push notices carry ids, never message text.
- Every route that reads a chat or contact checks visibility (`seeConversation`, `canSeeContact`) and returns data through `viewContact` / `viewMessage` / `conversationRow`.
- API-key access is deny by default: a new route needs `admin` unless added to `SCOPE_RULES` in `auth.ts`.
- Outbound URLs supplied by users go through `netguard.ts`.
- Official Cloud API only. No WhatsApp Web automation.
- New Meta behaviour also needs a Simulator equivalent. Don't claim something works on real WhatsApp unless it was tested on a real number.
- Ask before adding an npm dependency.

## Tests

`npm test` uses `node:test`. Copy the setup block at the top of `server/test/security.test.ts` (in-memory database, `seedDemo()`, `app.inject`). Demo logins: `demo@`, `sky@`, `noor@tripletick.local`, password `tripletick`. Never point a test at `./data`.
