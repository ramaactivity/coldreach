import type { gmail_v1 } from "googleapis";

/**
 * "Beresin Inbox": ColdReach labels the mail its own campaigns cause and
 * archives the noise, so a real reply is never buried under bounces.
 *
 * Archive = remove the INBOX label from the one message we judged — never
 * delete, never trash. A thread stays in the inbox while any other message in
 * it (e.g. a human reply) still carries INBOX, so archiving a bounce can't
 * hide the conversation around it.
 */
export const TIDY_LABELS = {
  root: { name: "ColdReach" },
  hot: { name: "ColdReach/1 Perlu Dibalas", color: { backgroundColor: "#fb4c2f", textColor: "#ffffff" } },
  answered: { name: "ColdReach/2 Sudah Dibalas", color: { backgroundColor: "#16a766", textColor: "#ffffff" } },
  ooo: { name: "ColdReach/3 Cuti - Nanti", color: { backgroundColor: "#ffad47", textColor: "#ffffff" } },
  lost: { name: "ColdReach/4 Tidak Tertarik", color: { backgroundColor: "#999999", textColor: "#ffffff" } },
  bounce: { name: "ColdReach/5 Bounce", color: { backgroundColor: "#cccccc", textColor: "#000000" } },
  promo: { name: "ColdReach/6 Iklan & Notifikasi", color: { backgroundColor: "#c9daf8", textColor: "#285bac" } },
} as const;

export type TidyKey = keyof typeof TIDY_LABELS;
export type TidyLabelIds = Record<TidyKey, string>;

/** Money / order mail is never auto-archived, whatever it was classified as. */
const MONEY_RX = /invoice|tagihan|transfer|bayar|pesanan|\border\b|booking|kwitansi|faktur|\bdp\b/i;
export function mentionsMoney(text: string): boolean {
  return MONEY_RX.test(text);
}

/** Look up (or create) the ColdReach labels in this mailbox. */
export async function ensureTidyLabels(gmail: gmail_v1.Gmail): Promise<TidyLabelIds> {
  const { data } = await gmail.users.labels.list({ userId: "me" });
  const byName = new Map((data.labels ?? []).map((l) => [l.name ?? "", l.id ?? ""]));
  const ids = {} as TidyLabelIds;
  // root first: Gmail nests "ColdReach/x" under an existing "ColdReach".
  for (const key of Object.keys(TIDY_LABELS) as TidyKey[]) {
    const def = TIDY_LABELS[key];
    let id = byName.get(def.name);
    if (!id) {
      const base = { name: def.name, labelListVisibility: "labelShow", messageListVisibility: "show" };
      const color = "color" in def ? def.color : undefined;
      const created = await gmail.users.labels
        .create({ userId: "me", requestBody: { ...base, color } })
        // A palette rejection must not block tidying — retry uncoloured.
        .catch(() => gmail.users.labels.create({ userId: "me", requestBody: base }));
      id = created.data.id ?? "";
    }
    if (!id) throw new Error(`label ${def.name} has no id`);
    ids[key] = id;
  }
  return ids;
}

/**
 * Label + archive single messages. Bounces and auto-replies are also marked
 * read; a refusal stays unread so a misclassified one still catches the eye
 * in its label, and ads/notifications keep their read state so an undo
 * restores them exactly.
 */
export async function archiveMessages(
  gmail: gmail_v1.Gmail,
  labels: TidyLabelIds,
  key: "bounce" | "ooo" | "lost" | "promo",
  messageIds: string[],
): Promise<void> {
  if (messageIds.length === 0) return;
  const removeLabelIds = key === "lost" || key === "promo" ? ["INBOX"] : ["INBOX", "UNREAD"];
  for (let i = 0; i < messageIds.length; i += 1000) {
    await gmail.users.messages.batchModify({
      userId: "me",
      requestBody: { ids: messageIds.slice(i, i + 1000), addLabelIds: [labels[key]], removeLabelIds },
    });
  }
}

/** Labels a team member put on a message by hand (not system, not ours). */
export function hasManualMark(labelIds: string[] | null | undefined, labels: TidyLabelIds): boolean {
  const ours = new Set(Object.values(labels));
  return (labelIds ?? []).some((l) => l === "STARRED" || (l.startsWith("Label_") && !ours.has(l)));
}

export type TidyRow = { metadata: { rule?: string; count?: number; undone_at?: string } | null };

/** "Kemarin" line for Beresin Inbox: what the pollers and the backlog button archived. */
export function tidySummary(rows: TidyRow[]): string | null {
  const sum: Record<string, number> = {};
  for (const { metadata: m } of rows) {
    if (!m?.rule || m.undone_at) continue;
    sum[m.rule] = (sum[m.rule] ?? 0) + (m.count ?? 0);
  }
  const n = (k: string) => (sum[k] ?? 0).toLocaleString("id-ID");
  const parts = [
    sum.bounce && `${n("bounce")} bounce`,
    sum.ooo && `${n("ooo")} balasan cuti`,
    sum.lost && `${n("lost")} tolakan`,
    sum.promo && `${n("promo")} iklan & notifikasi`,
    sum.backlog && `${n("backlog")} dari tumpukan lama`,
  ].filter(Boolean);
  return parts.length ? `• Inbox dirapikan 24 jam terakhir: ${parts.join(", ")} diarsip (cek label ColdReach di Gmail)` : null;
}
