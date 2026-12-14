// Self-check for the Cari Lead "Riwayat tarik otomatis" fold.
import assert from "node:assert/strict";
import { foldAutoSourceDays, isAutoSourceRow } from "../src/lib/apollo-history.ts";

// Tagged rows win; untagged rows count as auto only at the cron's minute.
assert.equal(isAutoSourceRow({ created_at: "2026-12-14T04:07:15Z", metadata: { source: "manual" } }), false);
assert.equal(isAutoSourceRow({ created_at: "2026-12-14T04:31:00Z", metadata: { source: "auto" } }), true);
assert.equal(isAutoSourceRow({ created_at: "2026-12-14T04:07:15Z", metadata: { count: 4 } }), true);
assert.equal(isAutoSourceRow({ created_at: "2026-12-14T04:31:00Z", metadata: { count: 4 } }), false);

// Days are WIB, newest first, gaps stay as zero rows.
const now = Date.parse("2026-12-14T05:00:00Z"); // 12:00 WIB, 14 Dec
const days = foldAutoSourceDays(
  [
    { created_at: "2026-12-14T04:07:00Z", metadata: { count: 4, imported: 3, source: "auto", persona: "HR" } },
    { created_at: "2026-12-13T18:07:00Z", metadata: { count: 2, imported: 2 } }, // 01:07 WIB on the 14th
    { created_at: "2026-12-13T16:07:00Z", metadata: { count: 5, imported: 5 } }, // 23:07 WIB on the 13th
    { created_at: "2026-12-13T16:30:00Z", metadata: { count: 9, imported: 9 } }, // manual, ignored
    { created_at: "2026-11-01T16:07:00Z", metadata: { count: 9, imported: 9 } }, // outside range
  ],
  3,
  now,
);
assert.deepEqual(days.map((d) => d.date), ["2026-12-14", "2026-12-13", "2026-12-12"]);
assert.deepEqual(days[0], { date: "2026-12-14", imported: 5, credits: 6, personas: { HR: 3 } });
assert.equal(days[1].imported, 5);
assert.equal(days[2].imported, 0);
console.log("check-apollo-history: ok");
