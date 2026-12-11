# 14 Better AI agent

**Needs:** 05, 06. Load the `claude-api` skill before touching model calls.

## Build

1. **Several agents.** `ai_agents(id, name, persona, instructions, model, enabled, channel_id NULL, hours 'always'|'working'|'away', max_replies)`. The first enabled match answers. Migrate today's settings into one agent. Bot "AI answer" steps can choose one.
2. **Knowledge.** Sources: text, web page (through `netguard`, 2 MB, no scripts run, up to 20 pages of the same site), PDF and CSV. Split into about 800-character chunks in an FTS5 table, ranked by BM25, best 6. Show what each source became, with refresh and delete. If a PDF reader is needed, propose the dependency first.
3. **Answers as JSON** `{reply, source_ids, confident, handoff_reason}`, checked by code: no sources or not confident means hand off. Keep `safeCustomerReply`. Show "from: Refund policy" to the agent, never to the customer.
4. **Tools, read only:** `get_order_status` and `find_product` (task 13; skip until it's built), always scoped in code to **this** customer; the model never supplies a contact id. `save_contact_field` only for fields listed on the agent, with type checks. Nothing that spends money, messages anyone else or changes consent.
5. **Cost.** `ai_usage(day, agent_id, model, input_tokens, output_tokens, calls)`, a monthly token cap per workspace, then hand-off with an admin notice. Default model for customer replies and summaries: `claude-haiku-5-5`, replacing today's Opus default. Pass the current `output_config` and fallback options only if the skill says that model supports them.
6. **Every answer is logged:** question, sources, reply, tokens, outcome. Thumbs up or down from staff. "Improve" lists questions it couldn't answer, with **Add to knowledge**.
7. **Playground:** ask it as a customer, see the sources.
8. Works with no key as now, using BM25 and quoting the best chunk.

## Tests (mocked model)
Instructions inside a customer message or web page don't change behaviour; asking for another customer's order returns nothing; the cap hands off; a malformed reply hands off; `max_replies` hands off; a person taking over mid-answer drops it.
