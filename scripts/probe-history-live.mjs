/**
 * History panel, on a real page: which rows it lists, and what their ages say.
 *
 * The two reports this exists for:
 *   1. a scheduled job's session showed up as a new untitled conversation, one
 *      more on every tick;
 *   2. every row's age read "just now", because a seconds timestamp had been
 *      scaled to milliseconds before the host's seconds-based formatter.
 *
 * Against a DISPOSABLE dashboard instance (its own HERMES_HOME, its own
 * state.db) with rows planted at known ages — never the user's own dashboard,
 * never the user's own store:
 *
 *   - a desktop chat 3 hours old   → "3 h ago"
 *   - a desktop chat 30 hours old  → "yesterday"
 *   - a desktop chat 5 days old    → "5 d ago"
 *   - two cron runs 1 minute old   → absent entirely
 *   - nothing is new enough to say "just now"
 *
 * Usage:
 *   HERMES_DASHBOARD_URL=http://127.0.0.1:9126 node scripts/probe-history-live.mjs <instance state.db>
 *
 * The instance needs the plugin installed in its own `$HERMES_HOME/plugins` and
 * listed under `plugins.enabled` in its `config.yaml`; its store must exist
 * first (opening `/chat` once is what creates it).
 */

import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const DASHBOARD = process.env.HERMES_DASHBOARD_URL ?? "http://127.0.0.1:9126";
const DB = process.argv[2];
if (!DB) throw new Error("pass the instance's state.db path");
const PORT = Number(process.env.CDP_PORT ?? 9251);
const EDGE = process.env.EDGE_PATH ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const UD = join(process.env.LOCALAPPDATA ?? ".", "Temp", `edge-cdp-probe-histlive-${process.pid}`);
mkdirSync(UD, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── plant rows ─────────────────────────────────────────────────────────────
const seed = String.raw`
import json, os, sqlite3, sys, time
db_path = sys.argv[1]
conn = sqlite3.connect(db_path)
now = time.time()

def add(sid, source, title, age_seconds, message_count=1, preview=""):
    started = now - age_seconds
    conn.execute("""
        INSERT OR REPLACE INTO sessions (id, source, title, started_at, last_activity_at,
                                         message_count, ended_at, profile_name)
        VALUES (?, ?, ?, ?, ?, ?, NULL, 'default')
    """, (sid, source, title, started, started, message_count))
    conn.execute("""
        INSERT INTO messages (session_id, role, content, timestamp)
        VALUES (?, 'user', ?, ?)
    """, (sid, preview or title, started))

add("probe-desktop-3h",  "desktop", "probe three hours old", 3 * 3600)
# A polling job's flood, newer than every conversation seeded below. This is the
# regression that emptied the panel: the client used to over-fetch a MIXED page
# (limit * 3) and filter it there, so once cron rows filled that window every
# older conversation fell off the end while still being in the store. 200 rows at
# six-minute intervals covers twenty hours, which is what this machine's job does.
for i in range(200):
    add(f"probe-cron-flood-{i}", "cron", f"PROBE-CRON-FLOOD-{i}", 300 + i * 360)
add("probe-desktop-30h", "desktop", "probe yesterday",       30 * 3600)
add("probe-desktop-5d",  "desktop", "probe five days old",   5 * 86400)
# Titled on purpose: the panel must drop these by source, not by "the title
# happens to be empty", so the assertion cannot pass for the wrong reason.
add("probe-cron-1m-a",   "cron",    "PROBE-CRON-MARKER-A",   60, message_count=0)
add("probe-cron-1m-b",   "cron",    "PROBE-CRON-MARKER-B",   45, message_count=0)
add("probe-cli-2h",      "cli",     "probe cli two hours",   2 * 3600)
conn.commit()
print(json.dumps({"now": now, "rows": [{"id": r[0], "source": r[1], "title": r[2], "started_at": r[3]} for r in conn.execute(
    "SELECT id, source, title, started_at FROM sessions ORDER BY started_at DESC")]}))
`;
const seeded = JSON.parse(execFileSync("python", ["-c", seed, DB], { encoding: "utf8" }));
console.log(`seeded ${seeded.rows.length} rows`);
for (const row of seeded.rows) {
  const age = Math.round((seeded.now - row.started_at) / 60);
  console.log(`  ${row.source.padEnd(8)} age=${String(age).padStart(5)}min  ${row.title ?? "(untitled)"}`);
}

// ── read the page ──────────────────────────────────────────────────────────
const child = spawn(
  EDGE,
  ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${UD}`,
   "--no-first-run", "--no-default-browser-check", "about:blank"],
  { stdio: "ignore" },
);
let ws;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  — ${detail}`}`);
};

try {
  for (let i = 0; i < 80; i += 1) {
    try {
      await fetch(`http://127.0.0.1:${PORT}/json/version`);
      break;
    } catch {
      await sleep(300);
    }
  }
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = list.find((t) => t.type === "page" && !t.url.startsWith("edge://"));
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (!msg.id) return;
    const call = pending.get(msg.id);
    if (!call) return;
    pending.delete(msg.id);
    msg.error ? call.reject(new Error(JSON.stringify(msg.error))) : call.resolve(msg.result);
  };
  const send = (method, params = {}) =>
    new Promise((ok, reject) => {
      const id = ++seq;
      pending.set(id, { resolve: ok, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${DASHBOARD}/chat` });
  await send("Page.bringToFront");

  let ready = false;
  for (let i = 0; i < 120 && !ready; i += 1) {
    await sleep(500);
    ready = await ev("Boolean(document.querySelector('textarea'))").catch(() => false);
  }
  check("plugin mounts on the page", ready === true);
  if (!ready) {
    console.log("url:", await ev("location.href"));
    console.log("body:", ((await ev("document.body.innerText")) ?? "").slice(0, 400));
  } else {
    await ev(`document.querySelector('[data-hb="history-toggle"]')?.click()`);
    await sleep(3000);

    const rows = await ev(`(() => {
      const panel = document.querySelector('[data-hb="history-panel"]');
      if (!panel) return { error: 'no panel' };
      return [...panel.querySelectorAll('[data-hb="history-row"]')].map((row) => {
        const spans = [...row.querySelectorAll('span')].map((s) => (s.textContent || '').trim());
        return { text: (row.innerText || '').replace(/\\n/g, ' ').trim(), spans };
      });
    })()`);

    if (rows?.error) {
      check("history panel opens", false, rows.error);
    } else {
      console.log("\n=== panel rows ===");
      rows.forEach((row, i) => console.log(`${String(i + 1).padStart(2)}. ${row.text}`));

      const blob = JSON.stringify(rows);
      check("the panel lists the seeded conversations", /probe three hours old/.test(blob), `${rows.length} rows`);
      check(
        "no cron row appears in the panel",
        !/PROBE-CRON-MARKER/.test(blob),
        rows.filter((r) => /PROBE-CRON-MARKER/.test(r.text)).map((r) => r.text).join(" | ") || "no marker rows",
      );
      check(
        "a 3-hour-old chat reads as hours, not 'just now'",
        rows.some((r) => /probe three hours old/.test(r.text) && /\b3 h ago\b/.test(r.text)),
        rows.find((r) => /probe three hours old/.test(r.text))?.text,
      );
      check(
        "a 30-hour-old chat reads as yesterday",
        rows.some((r) => /probe yesterday/.test(r.text) && /yesterday/i.test(r.text)),
        rows.find((r) => /probe yesterday/.test(r.text))?.text,
      );
      check(
        "a 5-day-old chat reads as days",
        rows.some((r) => /probe five days old/.test(r.text) && /\b5 d ago\b/.test(r.text)),
        rows.find((r) => /probe five days old/.test(r.text))?.text,
      );
      check(
        "no row claims 'just now' when nothing is that new",
        !/just now|刚刚/.test(blob),
        rows.filter((r) => /just now|刚刚/.test(r.text)).map((r) => r.text).join(" | "),
      );
    }
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  if (failed) process.exitCode = 1;
} finally {
  try {
    ws?.close();
  } catch {
    /* gone */
  }
  child.kill();
  await sleep(600);
  try {
    rmSync(UD, { recursive: true, force: true });
  } catch {
    /* Edge may still hold it */
  }
}
