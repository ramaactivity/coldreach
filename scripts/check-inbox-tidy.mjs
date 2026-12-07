// Self-check for src/lib/inbox-tidy.ts against a fake Gmail client.
// Run: node scripts/check-inbox-tidy.mjs
import assert from "node:assert/strict";
import {
  TIDY_LABELS,
  archiveMessages,
  ensureTidyLabels,
  hasManualMark,
  mentionsMoney,
} from "../src/lib/inbox-tidy.ts";

function fakeGmail(existing, { rejectColor = false } = {}) {
  const calls = { create: [], batchModify: [] };
  let n = 0;
  const gmail = {
    users: {
      labels: {
        list: async () => ({ data: { labels: existing } }),
        create: async ({ requestBody }) => {
          calls.create.push(requestBody);
          if (rejectColor && requestBody.color) throw new Error("invalid color");
          return { data: { id: `Label_new${++n}` } };
        },
      },
      messages: {
        batchModify: async ({ requestBody }) => {
          calls.batchModify.push(requestBody);
          return { data: {} };
        },
      },
    },
  };
  return { gmail, calls };
}

// Existing labels are reused, missing ones created, root first.
{
  const { gmail, calls } = fakeGmail([{ name: "ColdReach", id: "Label_root" }, { name: "Pitching", id: "Label_9" }]);
  const ids = await ensureTidyLabels(gmail);
  assert.equal(ids.root, "Label_root");
  assert.equal(calls.create.length, Object.keys(TIDY_LABELS).length - 1);
  assert.equal(calls.create[0].name, "ColdReach/1 Perlu Dibalas");
  assert.ok(calls.create[0].color, "labels are created with a colour");
}

// A palette rejection falls back to an uncoloured label instead of failing.
{
  const { gmail, calls } = fakeGmail([], { rejectColor: true });
  const ids = await ensureTidyLabels(gmail);
  assert.ok(ids.bounce.startsWith("Label_new"));
  assert.ok(calls.create.some((c) => c.name === "ColdReach/5 Bounce" && !c.color));
}

const labels = { root: "L0", hot: "L1", answered: "L2", ooo: "L3", lost: "L4", bounce: "L5", promo: "L6" };

// Bounce: archived + read. Refusal: archived, stays unread. Chunks of 1000.
{
  const { gmail, calls } = fakeGmail([]);
  await archiveMessages(gmail, labels, "bounce", Array.from({ length: 1500 }, (_, i) => `m${i}`));
  assert.equal(calls.batchModify.length, 2);
  assert.deepEqual(calls.batchModify[0].removeLabelIds, ["INBOX", "UNREAD"]);
  assert.deepEqual(calls.batchModify[0].addLabelIds, ["L5"]);
  await archiveMessages(gmail, labels, "lost", ["x"]);
  assert.deepEqual(calls.batchModify[2].removeLabelIds, ["INBOX"]);
  // Ads keep their read state so an undo restores them exactly.
  await archiveMessages(gmail, labels, "promo", ["y"]);
  assert.deepEqual(calls.batchModify[3].removeLabelIds, ["INBOX"]);
  assert.deepEqual(calls.batchModify[3].addLabelIds, ["L6"]);
  await archiveMessages(gmail, labels, "ooo", []);
  assert.equal(calls.batchModify.length, 4, "nothing to archive = no API call");
}

// Hand-made marks block archiving; our own and system labels don't.
assert.equal(hasManualMark(["INBOX", "UNREAD", "CATEGORY_UPDATES"], labels), false);
assert.equal(hasManualMark(["INBOX", "L1"], labels), false);
assert.equal(hasManualMark(["INBOX", "STARRED"], labels), true);
assert.equal(hasManualMark(["INBOX", "Label_77"], labels), true);
assert.equal(hasManualMark(undefined, labels), false);

// Money talk keeps a message in the inbox.
assert.equal(mentionsMoney("Mohon kirim invoice untuk DP acara"), true);
assert.equal(mentionsMoney("Sudah transfer ya kak"), true);
assert.equal(mentionsMoney("Kami ada pesanan 200 box"), true);
assert.equal(mentionsMoney("Terima kasih, kami belum butuh saat ini"), false);
assert.equal(mentionsMoney("border of the page"), false);

console.log("check-inbox-tidy: ok");

// Digest "kemarin" line: sums per rule, skips undone backlog runs.
{
  const { tidySummary } = await import("../src/lib/inbox-tidy.ts");
  assert.equal(tidySummary([]), null);
  assert.equal(
    tidySummary([
      { metadata: { rule: "bounce", count: 1200 } },
      { metadata: { rule: "bounce", count: 4 } },
      { metadata: { rule: "ooo", count: 3 } },
      { metadata: { rule: "promo", count: 2500 } },
      { metadata: { rule: "backlog", count: 500, undone_at: "2026-12-07" } },
      { metadata: null },
    ]),
    "• Inbox dirapikan 24 jam terakhir: 1.204 bounce, 3 balasan cuti, 2.500 iklan & notifikasi diarsip (cek label ColdReach di Gmail)",
  );
  console.log("ok tidySummary");
}
