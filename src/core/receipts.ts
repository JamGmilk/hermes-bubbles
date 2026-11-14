/**
 * The attachment record the transcript reads back.
 *
 * WHY THIS EXISTS
 *
 * Every history channel the gateway offers drops the attachment references:
 *
 *   - `session.resume`'s `messages` come from the display projection
 *     (`tui_gateway/session_history.py`), which re-writes a user row's body to
 *     the text the user typed and never the `@file:` / `@image:` lines;
 *   - `GET /api/sessions/{id}/messages` returns the same projected body;
 *   - and the raw row that DOES carry them (`messages.content` with
 *     `active = 0`, the model-facing envelope) is not in any client-facing
 *     projection at all.
 *
 * So a reopened session can never rebuild its attachment rows from the backend.
 * The only reliable record is the one written at send time, keyed by the row the
 * backend acknowledged — same idea as the object URLs the bubble already keeps
 * for a live send, just persisted.
 *
 * Storage is `localStorage` (per browser, per profile) and deliberately
 * best-effort: the plugin must work where storage is refused (private mode), it
 * just loses the receipt there. Pure string handling, no `window` access, so the
 * format is testable (AGENTS.md 铁律 1).
 */

import type { MessageAttachment } from "./attachments";

export const ATTACHMENT_RECEIPTS_PREFIX = "hermes-bubbles-attachments:";

/** The smallest storage surface this module needs. */
export interface ReceiptStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** One turn's attachments, as stored. */
export interface AttachmentReceipt {
  /** The durable user row this turn became (what `prompt.submit` acked). */
  rowId: number;
  attachments: MessageAttachment[];
}

/**
 * How many turns to remember per session.
 *
 * A receipt is a few hundred bytes. The cap is about bounding a long-lived
 * session's key rather than about space: past a few hundred turns the old rows
 * are far enough up the transcript that losing their thumbnails is invisible,
 * while an unbounded key grows on every send forever.
 */
export const MAX_RECEIPTS_PER_SESSION = 200;

export function receiptsKey(sessionId: string, profile?: string | null): string {
  return `${ATTACHMENT_RECEIPTS_PREFIX}${profile ?? ""}:${sessionId}`;
}

/**
 * The stored records for one session, as a rowId → attachments map.
 *
 * A malformed value reads as "no receipts": a transcript that lost its
 * attachment rows is a smaller failure than a page that throws while projecting.
 */
export function readReceipts(
  storage: ReceiptStorage | null,
  sessionId: string,
  profile?: string | null,
): Map<number, MessageAttachment[]> {
  const out = new Map<number, MessageAttachment[]>();
  if (!storage || !sessionId) return out;
  let parsed: unknown;
  try {
    const raw = storage.getItem(receiptsKey(sessionId, profile));
    if (!raw) return out;
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!Array.isArray(parsed)) return out;
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const { rowId, attachments } = entry as { rowId?: unknown; attachments?: unknown };
    if (typeof rowId !== "number" || !Number.isFinite(rowId) || !Array.isArray(attachments)) continue;
    const items = attachments.filter(isAttachment);
    if (items.length) out.set(rowId, items);
  }
  return out;
}

/** Add (or replace) one turn's record and write the whole list back. */
export function writeReceipt(
  storage: ReceiptStorage | null,
  sessionId: string,
  rowId: number,
  attachments: readonly MessageAttachment[],
  profile?: string | null,
): void {
  if (!storage || !sessionId || !Number.isFinite(rowId) || !attachments.length) return;
  const existing = readReceipts(storage, sessionId, profile);
  // A blob URL is only meaningful for the page that made it: persisting it
  // would come back as a dead link on the next load, so it is dropped here and
  // the row falls back to the path/name the bubble draws anyway.
  existing.set(
    rowId,
    attachments.map((item) => (item.preview?.startsWith("blob:") ? { ...item, preview: undefined } : item)),
  );
  const entries: AttachmentReceipt[] = [...existing.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(-MAX_RECEIPTS_PER_SESSION)
    .map(([id, items]) => ({ rowId: id, attachments: items }));
  try {
    storage.setItem(receiptsKey(sessionId, profile), JSON.stringify(entries));
  } catch {
    // Quota or a locked-down browser: the live bubble still has its snapshot.
  }
}

/**
 * Attach stored records to the user rows that came back without any.
 *
 * A row that already carries attachments (the WS stream still has them for a
 * turn that just happened) is left alone: the live record is the richer one.
 */
export function mergeReceipts<T extends { kind: string; rowId?: number; attachments?: MessageAttachment[] }>(
  items: readonly T[],
  receipts: Map<number, MessageAttachment[]>,
): T[] {
  if (!receipts.size) return items as T[];
  return items.map((item) => {
    if (item.kind !== "user") return item;
    if (item.attachments?.length) return item;
    const stored = typeof item.rowId === "number" ? receipts.get(item.rowId) : undefined;
    return stored?.length ? { ...item, attachments: stored } : item;
  });
}

/** Whether a stored record is shaped like an attachment the bubble can draw. */
function isAttachment(value: unknown): value is MessageAttachment {
  if (!value || typeof value !== "object") return false;
  const item = value as { kind?: unknown; name?: unknown };
  return (
    typeof item.name === "string" &&
    (item.kind === "image" || item.kind === "video" || item.kind === "file" || item.kind === "pdf")
  );
}
