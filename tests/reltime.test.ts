import { describe, expect, it } from "vitest";

import { messagesFor } from "../src/core/i18n";
import { relativeBucket, relativeTimeLabel } from "../src/core/reltime";

/**
 * The regression this file exists for: every history row read "just now".
 *
 * `session.list` sends `started_at` in unix **seconds**; the panel multiplied it
 * by 1000 and handed it to the host's `timeAgo`, which subtracts it from
 * `Date.now() / 1000`. The delta came out around -1.79e12, which is `< 60`, so
 * every row claimed to be brand new. The check that matters most here is
 * therefore "an old timestamp does not render as new".
 */
const NOW = 1_800_000_000; // seconds; a fixed clock keeps the buckets exact
const en = messagesFor("en");
const zh = messagesFor("zh");

describe("relativeBucket", () => {
  it("returns nothing for a row with no usable timestamp", () => {
    expect(relativeBucket(0, NOW)).toBeNull();
    expect(relativeBucket(-5, NOW)).toBeNull();
    expect(relativeBucket(Number.NaN, NOW)).toBeNull();
  });

  it("buckets seconds-ago, not milliseconds-ago", () => {
    expect(relativeBucket(NOW - 5, NOW)).toEqual({ kind: "now" });
    expect(relativeBucket(NOW - 59, NOW)).toEqual({ kind: "now" });
    expect(relativeBucket(NOW - 60, NOW)).toEqual({ kind: "minutes", value: 1 });
    expect(relativeBucket(NOW - 59 * 60, NOW)).toEqual({ kind: "minutes", value: 59 });
    expect(relativeBucket(NOW - 60 * 60, NOW)).toEqual({ kind: "hours", value: 1 });
    expect(relativeBucket(NOW - 23 * 3600, NOW)).toEqual({ kind: "hours", value: 23 });
    expect(relativeBucket(NOW - 30 * 3600, NOW)).toEqual({ kind: "yesterday" });
    expect(relativeBucket(NOW - 47 * 3600, NOW)).toEqual({ kind: "yesterday" });
    expect(relativeBucket(NOW - 48 * 3600, NOW)).toEqual({ kind: "days", value: 2 });
    expect(relativeBucket(NOW - 30 * 86_400, NOW)).toEqual({ kind: "days", value: 30 });
  });

  it("clamps a future timestamp to now instead of falling through", () => {
    // Clock skew between the host and this browser is real; a row stamped ahead
    // must not produce a negative bucket or a nonsense age.
    expect(relativeBucket(NOW + 600, NOW)).toEqual({ kind: "now" });
  });

  it("reads an hour-old row as an hour, not as fresh", () => {
    // The original bug in one assertion: an hour-old timestamp must never land
    // in the `< 60` branch.
    const bucket = relativeBucket(NOW - 3600, NOW);
    expect(bucket).not.toEqual({ kind: "now" });
    expect(relativeTimeLabel(NOW - 3600, en, NOW)).toBe("1 h ago");
  });
});

describe("relativeTimeLabel", () => {
  it("renders each bucket in English", () => {
    expect(relativeTimeLabel(NOW - 3, en, NOW)).toBe("just now");
    expect(relativeTimeLabel(NOW - 5 * 60, en, NOW)).toBe("5 min ago");
    expect(relativeTimeLabel(NOW - 3 * 3600, en, NOW)).toBe("3 h ago");
    expect(relativeTimeLabel(NOW - 30 * 3600, en, NOW)).toBe("yesterday");
    expect(relativeTimeLabel(NOW - 4 * 86_400, en, NOW)).toBe("4 d ago");
  });

  it("renders each bucket in Chinese", () => {
    expect(relativeTimeLabel(NOW - 3, zh, NOW)).toBe("刚刚");
    expect(relativeTimeLabel(NOW - 5 * 60, zh, NOW)).toBe("5 分钟前");
    expect(relativeTimeLabel(NOW - 3 * 3600, zh, NOW)).toBe("3 小时前");
    expect(relativeTimeLabel(NOW - 30 * 3600, zh, NOW)).toBe("昨天");
    expect(relativeTimeLabel(NOW - 4 * 86_400, zh, NOW)).toBe("4 天前");
  });

  it("renders nothing for a missing timestamp rather than inventing 'now'", () => {
    expect(relativeTimeLabel(0, en, NOW)).toBe("");
    expect(relativeTimeLabel(Number.NaN, en, NOW)).toBe("");
  });

  it("defaults to the real clock", () => {
    const realNow = Date.now() / 1000;
    expect(relativeTimeLabel(realNow - 7200, en)).toBe("2 h ago");
  });
});
