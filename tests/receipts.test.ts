import { describe, expect, it } from "vitest";

import {
  ATTACHMENT_RECEIPTS_PREFIX,
  MAX_RECEIPTS_PER_SESSION,
  mergeReceipts,
  readReceipts,
  receiptsKey,
  writeReceipt,
  type ReceiptStorage,
} from "../src/core/receipts";
import type { MessageAttachment } from "../src/core/attachments";

/** A storage double that keeps everything in one object (localStorage shape). */
function makeStorage(): ReceiptStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

const psd: MessageAttachment = {
  kind: "file",
  name: "reference.psd",
  ref: "@file:attachments/reference.psd",
  path: "attachments/reference.psd",
};

describe("attachment receipts", () => {
  it("scopes the key by profile and session", () => {
    // Two profiles driving different repos must not hand each other attachment
    // rows, so the profile is part of the key rather than a filter applied later.
    expect(receiptsKey("s1", "work")).toBe(`${ATTACHMENT_RECEIPTS_PREFIX}work:s1`);
    expect(receiptsKey("s1", null)).toBe(`${ATTACHMENT_RECEIPTS_PREFIX}:s1`);
    expect(receiptsKey("s1", "work")).not.toBe(receiptsKey("s1", "personal"));
  });

  it("round-trips one turn's attachments", () => {
    const storage = makeStorage();
    writeReceipt(storage, "s1", 42, [psd]);
    expect(readReceipts(storage, "s1").get(42)).toEqual([psd]);
  });

  it("reads nothing from an absent or malformed key", () => {
    const storage = makeStorage();
    expect(readReceipts(storage, "s1").size).toBe(0);
    storage.setItem(receiptsKey("s1"), "{not json");
    expect(readReceipts(storage, "s1").size).toBe(0);
    storage.setItem(receiptsKey("s1"), JSON.stringify([{ rowId: "x" }, { attachments: [] }, null]));
    expect(readReceipts(storage, "s1").size).toBe(0);
  });

  it("works with no storage at all (private mode / sandboxed frame)", () => {
    // The plugin must still send: a missing receipt only costs the reopened
    // transcript its attachment row, never the turn itself.
    expect(() => writeReceipt(null, "s1", 1, [psd])).not.toThrow();
    expect(readReceipts(null, "s1").size).toBe(0);
  });

  it("drops a blob: preview instead of persisting a dead link", () => {
    // An object URL belongs to the document that made it. Coming back after a
    // reload, `blob:` would point at nothing — the row falls back to the name
    // and path the bubble draws anyway.
    const storage = makeStorage();
    writeReceipt(storage, "s1", 7, [
      { kind: "image", name: "shot.png", preview: "blob:http://localhost/abc" },
      { kind: "image", name: "kept.png", preview: "data:image/png;base64,AAAA" },
    ]);
    const stored = readReceipts(storage, "s1").get(7) ?? [];
    expect(stored[0]?.preview).toBeUndefined();
    expect(stored[1]?.preview).toBe("data:image/png;base64,AAAA");
  });

  it("replaces a row's record rather than appending a second one", () => {
    const storage = makeStorage();
    writeReceipt(storage, "s1", 5, [psd]);
    writeReceipt(storage, "s1", 5, [{ kind: "file", name: "later.txt", path: "attachments/later.txt" }]);
    expect(readReceipts(storage, "s1").get(5)).toEqual([
      { kind: "file", name: "later.txt", path: "attachments/later.txt" },
    ]);
  });

  it("keeps insert order and caps the list at the newest entries", () => {
    const storage = makeStorage();
    // Written out of order on purpose: the cap must drop the OLDEST row ids, not
    // the ones that happened to be written first.
    for (const rowId of [300, 100, 200]) writeReceipt(storage, "s1", rowId, [psd]);
    expect([...readReceipts(storage, "s1").keys()]).toEqual([100, 200, 300]);

    for (let rowId = 1000; rowId < 1000 + MAX_RECEIPTS_PER_SESSION + 5; rowId += 1) {
      writeReceipt(storage, "s1", rowId, [psd]);
    }
    const keys = [...readReceipts(storage, "s1").keys()];
    expect(keys).toHaveLength(MAX_RECEIPTS_PER_SESSION);
    expect(keys.at(-1)).toBe(1000 + MAX_RECEIPTS_PER_SESSION + 4);
    // The three early rows fell off the front; the newest are all present.
    expect(keys.includes(100)).toBe(false);
  });

  it("ignores a write with nothing to record", () => {
    const storage = makeStorage();
    writeReceipt(storage, "s1", 1, []);
    expect(storage.data.size).toBe(0);
    writeReceipt(storage, "", 1, [psd]);
    expect(storage.data.size).toBe(0);
  });
});

describe("mergeReceipts", () => {
  it("fills a user row that lost its attachments", () => {
    const receipts = new Map<number, MessageAttachment[]>([[9, [psd]]]);
    const items = mergeReceipts([{ kind: "user", rowId: 9 }], receipts);
    expect(items[0]).toMatchObject({ kind: "user", rowId: 9, attachments: [psd] });
  });

  it("never overrides a row that still carries its own", () => {
    // A live turn's snapshot already has the richer record (with a preview URL);
    // the stored copy must not replace it.
    const live: MessageAttachment = { kind: "image", name: "shot.png", preview: "blob:1" };
    const receipts = new Map<number, MessageAttachment[]>([[9, [psd]]]);
    const items = mergeReceipts([{ kind: "user", rowId: 9, attachments: [live] }], receipts);
    expect(items[0]?.attachments).toEqual([live]);
  });

  it("leaves non-user rows and unknown row ids alone", () => {
    const receipts = new Map<number, MessageAttachment[]>([[9, [psd]]]);
    const rows: { kind: string; rowId?: number; attachments?: MessageAttachment[] }[] = [
      { kind: "assistant", rowId: 9 },
      { kind: "user", rowId: 99 },
      { kind: "user" },
    ];
    const items = mergeReceipts(rows, receipts);
    expect(items.every((item) => item.attachments === undefined)).toBe(true);
  });
});
