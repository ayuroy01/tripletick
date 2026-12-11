/**
 * Custom fields an agent is never shown can still be copied into a chat by a `{{field}}` in a bot message
 * or a template. We warn about it, but don't block it: sending the customer their own address is sometimes the point.
 */
export function sensitiveUsed(texts: (string | undefined)[], sensitive: string[], variables = ''): string[] {
  const hidden = new Set(sensitive.map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (!hidden.size) return [];
  const used = new Set<string>();
  for (const t of texts) for (const m of String(t ?? '').matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)) used.add(m[1].toLowerCase());
  // A template lists the field behind each placeholder, in order, in a comma separated list.
  for (const v of variables.split(',')) used.add(v.trim().toLowerCase());
  return [...used].filter((k) => hidden.has(k));
}
