/**
 * Relative time for a stored session row, in the history panel's words.
 *
 * Pure, and the ONLY place that decides how an age is bucketed: the panel used
 * to hand the value to the host's `sdk.utils.timeAgo`, which reads **unix
 * seconds** (`Date.now() / 1000 - ts`) while `session.list` rows had already
 * been multiplied by 1000. The subtraction produced a delta of about
 * -1.79e12, which is `< 60`, which is `"just now"` — so every row in the list
 * claimed to be brand new, forever.
 *
 * Two rules keep that from coming back:
 *
 *   - the parameter is named `seconds` and is never scaled here;
 *   - a timestamp in the future (clock skew, a row written ahead of this
 *     machine) clamps to "just now" instead of falling through a comparison
 *     chain that assumed the past.
 *
 * Buckets mirror the host's: just now / minutes / hours / yesterday / days. The
 * 48-hour "yesterday" boundary is the host's too, so a dashboard user reading
 * both surfaces sees the same wording for the same age.
 */

import type { Messages } from "./i18n";

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Which bucket an age falls in, before it becomes words. */
export type RelativeBucket =
  | { kind: "now" }
  | { kind: "minutes"; value: number }
  | { kind: "hours"; value: number }
  | { kind: "yesterday" }
  | { kind: "days"; value: number };

/**
 * Bucket one age. `seconds` is the row's unix timestamp, `now` the current one,
 * both in **seconds**; `now` is injectable so the buckets are testable without
 * a fake clock.
 */
export function relativeBucket(seconds: number, now = Date.now() / 1000): RelativeBucket | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const delta = Math.max(0, now - seconds);
  if (delta < MINUTE) return { kind: "now" };
  if (delta < HOUR) return { kind: "minutes", value: Math.floor(delta / MINUTE) };
  if (delta < DAY) return { kind: "hours", value: Math.floor(delta / HOUR) };
  if (delta < 2 * DAY) return { kind: "yesterday" };
  return { kind: "days", value: Math.floor(delta / DAY) };
}

/**
 * The label under a history row.
 *
 * A row with no usable timestamp renders nothing rather than "just now": a
 * blank is honest about missing data, and an invented "now" is what this file
 * exists to stop.
 */
export function relativeTimeLabel(
  seconds: number,
  t: Messages,
  now = Date.now() / 1000,
): string {
  const bucket = relativeBucket(seconds, now);
  if (!bucket) return "";
  switch (bucket.kind) {
    case "now":
      return t.justNow;
    case "minutes":
      return t.minutesAgo(bucket.value);
    case "hours":
      return t.hoursAgo(bucket.value);
    case "yesterday":
      return t.yesterdayShort;
    case "days":
      return t.daysAgo(bucket.value);
  }
}
