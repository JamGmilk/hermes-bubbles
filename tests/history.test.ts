import { beforeEach, describe, expect, it } from "vitest";

import { projectHistory, resetHistoryIdCounter, timelineFromSnapshot } from "../src/core/history";

beforeEach(() => {
  resetHistoryIdCounter();
});

describe("projectHistory", () => {
  it("projects user and assistant rows in order", () => {
    const items = projectHistory([
      { role: "user", text: "你好", row_id: 1, timestamp: 1_700_000_000 },
      { role: "assistant", text: "你好，有什么可以帮的", row_id: 2 },
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "user", text: "你好", rowId: 1 });
    expect(items[1]).toMatchObject({ kind: "assistant", text: "你好，有什么可以帮的", streaming: false });
  });

  it("converts the timestamp from unix seconds to milliseconds", () => {
    const items = projectHistory([{ role: "user", text: "x", timestamp: 1_700_000_000 }]);
    expect(items[0]?.at).toBe(1_700_000_000_000);
  });

  it("drops hidden rows (model-facing scaffolding)", () => {
    const items = projectHistory([
      { role: "user", text: "系统脚手架", display_kind: "hidden" },
      { role: "user", text: "真实提问" },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ text: "真实提问" });
  });

  it("drops empty rows", () => {
    const items = projectHistory([
      { role: "user", text: "   " },
      { role: "assistant", text: "" },
      { role: "user", text: "有内容" },
    ]);
    expect(items).toHaveLength(1);
  });

  it("projects machinery rows as notices instead of user bubbles", () => {
    // The gateway injects synthetic turns ("a background process finished")
    // with role: "user". Rendering them by role painted the model-facing
    // envelope as a human bubble — the "reopened session shows a sending
    // message" report. They are machinery, so they read as notices.
    const items = projectHistory([
      {
        role: "user",
        display_kind: "process_complete",
        text: "[IMPORTANT: Background process proc_1 completed normally (exit code 0).",
      },
      { role: "user", display_kind: "async_delegation_complete", text: "[IMPORTANT: 3 background processes completed." },
      { role: "user", display_kind: "internal_notification", text: "[IMPORTANT: Background process proc_2 exited (exit code 1)." },
      { role: "user", display_kind: "model_switch", text: "[System: The active model for this chat has changed to glm-4.5-flash" },
      { role: "user", display_kind: "auto_continue", text: "[System note: Your previous turn was interrupted mid-run" },
      { role: "user", text: "真正的提问" },
    ]);
    expect(items).toHaveLength(6);
    expect(items.filter((i) => i.kind === "user")).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "notice", noticeKind: "process", text: "" });
    expect(items[1]).toMatchObject({ kind: "notice", noticeKind: "subagents" });
    expect(items[2]).toMatchObject({ kind: "notice", noticeKind: "background" });
    expect(items[3]).toMatchObject({ kind: "notice", noticeKind: "model" });
    expect(items[4]).toMatchObject({ kind: "notice", noticeKind: "continue" });
    // The raw row is kept for the hover title, not for the bubble body.
    expect((items[0] as { detail?: string }).detail).toContain("Background process");
  });

  it("keeps a steered message's text and drops the protocol envelope", () => {
    // Mid-turn input is stored wrapped in the marker the model needs. Showing
    // the wrapper turns one sentence into four lines of protocol text.
    const items = projectHistory([
      {
        role: "user",
        display_kind: "steer",
        text: "[OUT-OF-BAND USER MESSAGE — a direct message from the user]\n先暂停，等我叫你\n[/OUT-OF-BAND USER MESSAGE]",
      },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", text: "先暂停，等我叫你" });
  });

  it("leaves a steered row alone when it carries no envelope", () => {
    const items = projectHistory([{ role: "user", display_kind: "steer", text: "普通文本" }]);
    expect(items[0]).toMatchObject({ kind: "user", text: "普通文本" });
  });

  it("projects tool rows with args and result, keyed by tool_call_id", () => {
    const items = projectHistory([
      {
        role: "tool",
        name: "read_file",
        tool_call_id: "call-1",
        context: "读取 src/app.ts",
        args: { path: "src/app.ts" },
        content: "file body",
      },
    ]);
    expect(items[0]).toMatchObject({
      kind: "tool",
      name: "read_file",
      toolId: "call-1",
      summary: "读取 src/app.ts",
      args: { path: "src/app.ts" },
      resultText: "file body",
    });
  });

  it("leaves resultText undefined when the projection omitted content", () => {
    const items = projectHistory([{ role: "tool", name: "terminal", tool_call_id: "c", context: "ls" }]);
    expect(items[0]).toMatchObject({ kind: "tool" });
    expect((items[0] as { resultText?: string }).resultText).toBeUndefined();
  });

  it("projects a row's reasoning as its own item above the reply", () => {
    const items = projectHistory([{ role: "assistant", text: "答", reasoning: "因为…" }]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "reasoning", text: "因为…" });
    expect(items[1]).toMatchObject({ kind: "assistant", text: "答" });
  });

  it("projects a reasoning-only row as a thinking block, not an empty reply", () => {
    const items = projectHistory([{ role: "assistant", text: "", reasoning: "只有推理" }]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "reasoning", text: "只有推理" });
  });

  it("renders system rows as notices, not as a speaker", () => {
    const items = projectHistory([{ role: "system", text: "会话已压缩" }]);
    expect(items[0]).toMatchObject({ kind: "notice", tone: "info", text: "会话已压缩" });
  });

  it("ignores unknown roles", () => {
    const items = projectHistory([{ role: "widget", text: "?" }]);
    expect(items).toHaveLength(0);
  });

  it("stringifies a structured tool content value", () => {
    const items = projectHistory([{ role: "tool", name: "x", content: { ok: true } }]);
    expect((items[0] as { resultText?: string }).resultText).toBe('{\n  "ok": true\n}');
  });
});

describe("timelineFromSnapshot", () => {
  it("reads ids, model and running state out of the snapshot", () => {
    const timeline = timelineFromSnapshot({
      session_id: "runtime-1",
      stored_session_id: "20261016_120000_abc",
      messages: [{ role: "user", text: "hi" }],
      info: { model: "deepseek-v4.1-flash", provider: "custom:hetune", title: "标题", running: true },
    });
    expect(timeline.meta).toMatchObject({
      runtimeId: "runtime-1",
      storedId: "20261016_120000_abc",
      model: "deepseek-v4.1-flash",
      provider: "custom:hetune",
      title: "标题",
      running: true,
      connected: true,
    });
    expect(timeline.items).toHaveLength(1);
  });

  it("survives a snapshot with no info block", () => {
    const timeline = timelineFromSnapshot({ session_id: "s" });
    expect(timeline.meta.runtimeId).toBe("s");
    expect(timeline.meta.running).toBe(false);
    expect(timeline.items).toEqual([]);
  });

  it("prefers info.running over the top-level flag when both are present", () => {
    const timeline = timelineFromSnapshot({ session_id: "s", running: false, info: { running: true } });
    expect(timeline.meta.running).toBe(true);
  });

  it("restores the task list from todo_state", () => {
    const timeline = timelineFromSnapshot({
      session_id: "s",
      todo_state: { revision: 3, todos: [{ id: "a", content: "写测试", status: "completed" }] },
    });
    expect(timeline.meta.todo).toEqual({
      revision: 3,
      todos: [{ id: "a", content: "写测试", status: "completed", parent: undefined }],
    });
  });

  it("leaves the task list null when the snapshot has none", () => {
    expect(timelineFromSnapshot({ session_id: "s" }).meta.todo).toBeNull();
    // The unused store's placeholder is not a list either.
    expect(timelineFromSnapshot({ session_id: "s", todo_state: { revision: 0, todos: [] } }).meta.todo).toBeNull();
  });
});

describe("the REST row shape (content, no text)", () => {
  // `GET /api/sessions/{id}/messages` — the route the history panel reopens a
  // stored session through — answers with `content` and NO `text` field, while
  // the WS `session.history` reply uses `text`. Reading only `text` projected
  // every reopened user row to "", which dropped the row AND its attachment row
  // (the `@file:` lines live in that same body). A freshly sent message showed
  // its files; the same message after a reload showed nothing at all.
  const row = {
    role: "user",
    content:
      '把形状先定下来\n\n@file:attachments/reference.psd\n\n--- Attached Context ---\n\n📎 @file:attachments/reference.psd (application/octet-stream, 12.0 MB)',
    timestamp: 1794600000,
  };

  it("projects the prose out of `content`", () => {
    const items = projectHistory([row as never]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", text: "把形状先定下来" });
  });

  it("recovers the attachment and names its path", () => {
    const items = projectHistory([row as never]);
    expect((items[0] as { attachments?: unknown[] }).attachments).toEqual([
      // `path` is what the bubble prints under the name: a file the user cannot
      // locate is a file they cannot verify was uploaded.
      { kind: "file", name: "reference.psd", ref: "@file:attachments/reference.psd", path: "attachments/reference.psd" },
    ]);
  });

  it("still prefers `text` when the WS shape provides it", () => {
    const items = projectHistory([{ role: "user", text: "ws 形状", content: "ignored" } as never]);
    expect(items[0]).toMatchObject({ kind: "user", text: "ws 形状" });
  });

  it("reads a structured multimodal body's text parts", () => {
    const items = projectHistory([
      { role: "user", content: [{ type: "text", text: "看这张图" }, { type: "image_url", image_url: { url: "data:..." } }] } as never,
    ]);
    expect(items[0]).toMatchObject({ kind: "user", text: "看这张图" });
  });
});
