import { describe, expect, it } from "vitest";

import {
  AUTOMATION_SESSION_SOURCES,
  isAutomationSource,
  recentSessions,
} from "../src/core/listing";

/**
 * The gateway's `session.list` is a shared feed: it drops only the internal
 * sandbox sources and hands back cron runs like any other row. This module is
 * what keeps a polling job from appearing as a new conversation every tick.
 */
describe("isAutomationSource", () => {
  it("knows every automation source the dashboard's own filter uses", () => {
    for (const source of AUTOMATION_SESSION_SOURCES) {
      expect(isAutomationSource(source)).toBe(true);
    }
    // The two that actually appear on this machine's store.
    expect(isAutomationSource("cron")).toBe(true);
    expect(isAutomationSource("webhook")).toBe(true);
  });

  it("treats human surfaces as conversations", () => {
    for (const source of ["desktop", "cli", "tui", "feishu", "weixin", "mattermost"]) {
      expect(isAutomationSource(source)).toBe(false);
    }
  });

  it("normalises case and whitespace, the way the backend does", () => {
    expect(isAutomationSource("CRON")).toBe(true);
    expect(isAutomationSource("  cron ")).toBe(true);
  });

  it("treats a missing source as a conversation", () => {
    // An unclassifiable row must not be hidden: hiding it would silently drop
    // somebody's chat, while showing it at worst adds a row.
    expect(isAutomationSource(undefined)).toBe(false);
    expect(isAutomationSource(null)).toBe(false);
    expect(isAutomationSource("")).toBe(false);
    expect(isAutomationSource("   ")).toBe(false);
  });
});

describe("recentSessions", () => {
  const rows = [
    { id: "a", source: "desktop" },
    { id: "cron-1", source: "cron" },
    { id: "b", source: "desktop" },
    { id: "cron-2", source: "cron" },
    { id: "c", source: "cli" },
  ];

  it("keeps only conversations, in the order the backend sent them", () => {
    expect(recentSessions(rows).map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("cuts to the limit AFTER filtering", () => {
    // The bug this guards: a limit applied before the filter lets the automated
    // rows consume the page and returns fewer conversations than asked for.
    expect(recentSessions(rows, 2).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("returns everything when no limit is given", () => {
    expect(recentSessions(rows).length).toBe(3);
  });

  it("does not mutate the row objects", () => {
    const input = [{ id: "a", source: "cron" as const }];
    recentSessions(input);
    expect(input).toEqual([{ id: "a", source: "cron" }]);
  });

  it("handles a page of nothing but automation rows", () => {
    expect(recentSessions([{ id: "x", source: "cron" }, { id: "y", source: "oneshot" }])).toEqual([]);
  });

  it("treats a zero limit as empty rather than as no limit", () => {
    expect(recentSessions(rows, 0)).toEqual([]);
  });
});
