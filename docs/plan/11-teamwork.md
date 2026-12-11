# 11 Teamwork in the inbox

Four pull requests, in this order.

## A. Never miss a chat
- Page `GET /api/conversations` with a cursor `(last_message_at, id)`, 50 at a time, and messages with `before=<id>`. Put the next cursor in an `x-next-cursor` header so existing API clients still get an array. Chats with a null `last_message_at` sort last.
- Keep scroll position when a live event refreshes the list. Check indexes with `EXPLAIN QUERY PLAN`.
- Search with SQLite FTS5 over message text, kept in step by triggers. Keep task 06's masking rules.
- Reminder and snooze get a date-time picker instead of a fixed 1 and 4 hours.

## B. Who's doing what
- `POST /api/conversations/:id/presence {state: 'viewing'|'typing'}` every 10 s, kept in memory for 25 s. A live event `presence` carries ids only. Show "Noor is typing" above the composer, and a confirm if someone else replied since you started writing.
- Collaborators: table `conversation_members(conversation_id, user_id)`. Members can see and reply. **Add it to `visibilityClause` in `auth.ts`**, the one place that decides. Assignee, managers and admins can add people.
- `@name` in notes: table `mentions(message_id, user_id, read_at)`. Notify by push without the text. A mention doesn't give access; offer to add the person as a collaborator.

## C. Scheduled messages
- Table `scheduled_messages(id, conversation_id, user_id, draft, send_at, state, error, created_at)`. The scheduler claims a row the way task 04 does, then calls `send()`, so window and consent are checked at send time. A failure notifies the author and adds a system note.
- Warn when scheduling if the window will have closed by then, and offer a template. A customer reply doesn't cancel it; show it at the top of the chat with Cancel.

## D. Teams and bulk actions
- `teams` and `team_members`; chats have an optional `team_id`; bot hand-off can pick a team. Availability toggle per person; `pickAgent` takes available people only, and leaves the chat unassigned if nobody is.
- Select many chats: assign, tag, resolve. One route, each chat permission-checked, replying with successes and failures.

## Tests
Pagination never skips or repeats under new messages; a removed collaborator loses access at once, including search; a scheduled message after STOP is blocked; a crash mid-send doesn't double-send; bulk actions skip chats the user can't see; away agents aren't picked.
