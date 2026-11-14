/**
 * `TranscriptMessage[]` → `Timeline`.
 *
 * A reloaded session arrives as history rows, not events. This projects them
 * onto the same `TimelineItem` shape `reduceEvent` produces, so the renderer
 * has exactly one input type.
 *
 * Row semantics: `docs/01-protocol-contract.md` §7.
 */

import { splitAttachmentRefs, type MessageAttachment } from "./attachments";
import type { AssistantItem, NoticeKind, Timeline, TimelineItem, ToolItem, Usage } from "./types";
import { reduceTodos } from "./reduce";

export interface TranscriptMessage {
  role?: string;
  text?: string | null;
  content?: unknown;
  tool_call_id?: string | null;
  timestamp?: number | null;
  row_id?: number | null;
  display_kind?: string | null;
  display_metadata?: unknown;
  name?: string | null;
  context?: string | null;
  args?: Record<string, unknown> | null;
  reasoning?: string | null;
  /** Assistant detail sidecars beyond `reasoning`. */
  [key: string]: unknown;
}

let historyCounter = 0;
function historyId(prefix: string): string {
  historyCounter += 1;
  return `h${prefix}-${historyCounter}`;
}

/** Test hook. */
export function resetHistoryIdCounter(): void {
  historyCounter = 0;
}

/**
 * The row's body, from either shape the backend uses.
 *
 * The WS `session.history` reply carries `text`; the REST
 * `GET /api/sessions/{id}/messages` — the route the history panel reopens a
 * stored session through — carries `content` and no `text` at all. Reading only
 * `text` made every reopened user row project to an empty string, so the row was
 * dropped entirely: no prose, and no attachment row either, because the `@file:`
 * lines live in the body that was read as "". (That is why a freshly sent
 * message showed its files while the same message after a reload showed nothing.)
 */
function rowText(row: TranscriptMessage): string {
  if (typeof row.text === "string" && row.text) return row.text;
  if (typeof row.content === "string") return row.content;
  // A structured payload (a multimodal turn) still names its text parts.
  if (Array.isArray(row.content)) {
    return row.content
      .map((part) =>
        typeof part === "string"
          ? part
          : part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
            ? String((part as { text: string }).text)
            : "",
      )
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

const ASSISTANT_DETAIL_KEYS = ["reasoning", "thinking", "reasoning_text"] as const;

function assistantReasoning(row: TranscriptMessage): string {
  const parts: string[] = [];
  for (const key of ASSISTANT_DETAIL_KEYS) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) parts.push(value);
  }
  return parts.join("\n\n");
}

/**
 * A history row's timestamp, in MILLISECONDS (the unit every timeline item uses).
 *
 * The wire sends seconds. This is the one place that scaling happens; nothing
 * downstream multiplies again.
 */
function timestampOf(row: TranscriptMessage, fallback: number): number {
  const ts = row.timestamp;
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return fallback;
  // Guard against a source that already sends milliseconds (a value this large
  // cannot be a plausible seconds-since-epoch stamp).
  return ts > 1e11 ? ts : ts * 1000;
}

/**
 * Backend machinery rows that are stored on the transcript with a `display_kind`
 * but were never spoken by the user.
 *
 * They arrive with `role: "user"` because that is how the gateway injects a
 * synthetic turn ("a background process finished", "3 delegations completed"),
 * so projecting them by role alone paints them as a human bubble whose body is
 * `[IMPORTANT: Background process proc_… completed normally (exit code 0).` —
 * the model-facing envelope, log dump and all. The desktop app renders the same
 * rows as system notices; so does this projection.
 *
 * `internal_notification` is the same idea under a different name: it is the
 * wake-up turn the gateway injects when a background process or delegation
 * reports back.
 */
const MACHINERY_KINDS: Record<string, NoticeKind> = {
  process_complete: "process",
  async_delegation_complete: "subagents",
  internal_notification: "background",
  model_switch: "model",
  auto_continue: "continue",
  personality_switch: "personality",
};

/**
 * The user-typed half of a `steer` row.
 *
 * A mid-turn message is persisted wrapped in the envelope the model needs
 * (`[OUT-OF-BAND USER MESSAGE — …]` … `[/OUT-OF-BAND USER MESSAGE]`). Showing
 * the envelope in a reopened session turns one sentence the user typed into
 * four lines of protocol text.
 */
function steerText(text: string): string {
  const match = /\[OUT-OF-BAND USER MESSAGE[^\]]*\]\s*([\s\S]*?)\s*\[\/OUT-OF-BAND USER MESSAGE\]/.exec(text);
  return (match?.[1] ?? text).trim();
}

/**
 * Project history rows. `hidden` rows are model-facing scaffolding and are
 * dropped; tool rows are kept with whatever the projection carries.
 */
export function projectHistory(
  messages: readonly TranscriptMessage[],
  now = Date.now(),
  /**
   * Attachments recorded at send time, by durable user row.
   *
   * The gateway's display projection drops the `@file:` / `@image:` lines from
   * every row it hands back, so a reopened transcript has nothing to rebuild an
   * attachment row from. The receipt written at send time is the only record;
   * see `core/receipts.ts` for why it has to live client-side.
   */
  receipts?: ReadonlyMap<number, MessageAttachment[]>,
): TimelineItem[] {
  const items: TimelineItem[] = [];

  for (const row of messages) {
    const role = row.role;
    if (role !== "user" && role !== "assistant" && role !== "tool" && role !== "system") continue;
    if (row.display_kind === "hidden") continue;

    const at = timestampOf(row, now);
    const rowId = typeof row.row_id === "number" ? row.row_id : undefined;
    const rawText = rowText(row);

    // A machinery row reads as a system notice, never as a speaker.
    const machinery = row.display_kind ? MACHINERY_KINDS[row.display_kind] : undefined;
    if (machinery) {
      const detail = rawText.trim();
      if (!detail) continue;
      items.push({ kind: "notice", id: historyId("notice"), at, text: "", tone: "info", noticeKind: machinery, detail });
      continue;
    }

    if (role === "tool") {
      const name = row.name ?? "tool";
      const item: ToolItem = {
        kind: "tool",
        id: historyId("tool"),
        at,
        toolId: row.tool_call_id ?? "",
        name,
        summary: row.context ?? "",
        // History does not record whether a call failed; the summary line is
        // the only signal and it is a display projection, not a verdict.
        status: "ok",
        args: row.args ?? undefined,
        resultText: row.content === undefined ? undefined : textOf(row.content),
      };
      items.push(item);
      continue;
    }

    const text = rawText;
    if (role === "user") {
      // A `steer` row is a real thing the user typed mid-turn, wrapped in the
      // envelope the model needs; show the sentence, not the envelope.
      const spoken = row.display_kind === "steer" ? steerText(text) : text;
      // Attachments ride the row as trailing `@file:` / `@image:` lines. They
      // belong in the bubble's attachment row, not in its prose.
      const split = splitAttachmentRefs(spoken);
      // The display projection strips the reference lines, so the body can be
      // pure prose while the turn still carried files. The receipt is what fills
      // that in; it never overrides a row that still has its own refs.
      const recorded =
        typeof rowId === "number" && receipts?.get(rowId)?.length ? receipts.get(rowId)! : null;
      const attachments = split.refs.length ? split.refs : recorded;
      if (!split.text.trim() && !attachments?.length) continue;
      items.push({
        kind: "user",
        id: historyId("user"),
        at,
        text: split.text,
        rowId,
        ...(attachments?.length ? { attachments } : {}),
      });
      continue;
    }

    if (role === "assistant") {
      const reasoning = assistantReasoning(row);
      if (!text.trim() && !reasoning) continue;
      // A stored row keeps its thinking on the row, but the transcript shows it
      // where it happened: a dim block above the reply. A row that holds
      // nothing but reasoning produces that block alone — projecting it as an
      // assistant item is what used to paint an empty bubble.
      if (reasoning) {
        items.push({ kind: "reasoning", id: historyId("reasoning"), at, text: reasoning, streaming: false });
      }
      if (!text.trim()) continue;
      const item: AssistantItem = {
        kind: "assistant",
        id: historyId("assistant"),
        at,
        text,
        streaming: false,
        rowId,
      };
      items.push(item);
      continue;
    }

    // system rows carry model-facing notes; surface them as notices rather
    // than pretending they are a speaker.
    if (!text.trim()) continue;
    items.push({ kind: "notice", id: historyId("notice"), at, text, tone: "info" });
  }

  return items;
}

export interface LiveSessionSnapshot {
  session_id?: string;
  stored_session_id?: string | null;
  messages?: TranscriptMessage[];
  message_count?: number;
  running?: boolean | null;
  /** Authoritative todo snapshot; attached by the backend on resume. */
  todo_state?: { todos?: unknown; revision?: number } | null;
  info?: {
    model?: string;
    provider?: string;
    title?: string;
    running?: boolean;
    reasoning_effort?: string;
    usage?: Usage | null;
    /** The session's own working directory (absent when it has none). */
    cwd?: string;
  } | null;
}

/** Build a full timeline from a `session.create` / `session.resume` / `session.activate` result. */
export function timelineFromSnapshot(
  snapshot: LiveSessionSnapshot,
  now = Date.now(),
  receipts?: ReadonlyMap<number, MessageAttachment[]>,
): Timeline {
  const info = snapshot.info ?? {};
  // Go through the same reducer the live event does, so a resumed session's
  // panel and a streaming one's cannot disagree about what a snapshot means.
  const todo = reduceTodos(null, (snapshot.todo_state ?? {}) as Record<string, unknown>) ?? null;
  return {
    items: projectHistory(snapshot.messages ?? [], now, receipts),
    meta: {
      runtimeId: snapshot.session_id ?? null,
      storedId: snapshot.stored_session_id ?? null,
      title: info.title ?? "",
      model: info.model ?? "",
      provider: info.provider ?? "",
      reasoningEffort: info.reasoning_effort ?? "",
      cwd: info.cwd ?? "",
      running: Boolean(info.running ?? snapshot.running),
      usage: info.usage ?? null,
      status: "",
      statusKind: "",
      connected: true,
      todo,
    },
  };
}
