/**
 * Which stored sessions the history panel's Recent list may show.
 *
 * The gateway's `session.list` feed drops only the *internal* sources
 * (`kanban` / `tool` / `oneshot` — `INTERNAL_LISTING_SOURCES`). A scheduled
 * run's session is an ordinary `cron` row, so it survives that filter: every
 * cron tick minted one more untitled conversation in the panel, and a
 * five-minute poll meant one more every five minutes.
 *
 * The dashboard's own sidebar does not drop these — it splits them (chats
 * exclude the set below, a separate section lists them). This plugin has no
 * automation section, so its Recent list mirrors the *chats* half of that
 * divide, which is also the half a person means by "history".
 *
 * Mirrors `AUTOMATION_SESSION_SOURCES` in the dashboard's
 * `web/src/pages/SessionsPage_sources.tsx`; keep the two in step.
 */
export const AUTOMATION_SESSION_SOURCES = [
  "cron",
  "tool",
  "oneshot",
  "api_server",
  "acp",
  "hermes_flow",
  "vulcan_delegate",
  "webhook",
] as const;

const AUTOMATION_SESSION_SOURCE_SET: ReadonlySet<string> = new Set(AUTOMATION_SESSION_SOURCES);

/**
 * Whether a row is machinery rather than a conversation.
 *
 * Lowercased because the backend compares the same way (`_denied_source`), and
 * a row whose `source` is missing is treated as a conversation: hiding a row we
 * cannot classify would silently lose someone's chat.
 */
export function isAutomationSource(source: string | null | undefined): boolean {
  const value = (source ?? "").trim().toLowerCase();
  return value.length > 0 && AUTOMATION_SESSION_SOURCE_SET.has(value);
}

export interface ListedSession {
  source?: string | null;
}

/**
 * The Recent list: automation rows removed, newest first, cut to `limit`.
 *
 * Callers must over-fetch from the gateway before calling this — filtering
 * after the page has been cut is how the automated rows would eat the visible
 * slots (on this machine they were roughly half of a 45-row page).
 */
export function recentSessions<T extends ListedSession>(rows: readonly T[], limit?: number): T[] {
  const manual = rows.filter((row) => !isAutomationSource(row.source));
  return limit === undefined ? manual : manual.slice(0, Math.max(0, limit));
}
