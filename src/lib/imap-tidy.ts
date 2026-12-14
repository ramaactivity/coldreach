import type { SupabaseClient } from "@supabase/supabase-js";
import { decrypt } from "@/lib/crypto";
import { imapClient, type SmtpConfig } from "@/lib/imap-smtp";
import { TIDY_LABELS, mentionsMoney } from "@/lib/inbox-tidy";
import { isOutOfOffice } from "@/lib/ooo";

/**
 * Beresin Inbox for Hostinger (IMAP) mailboxes, which have folders instead of
 * labels: bounces, auto-replies and automated notices move to the ColdReach
 * folders; mail from people stays. Only mail older than a day moves, so the
 * bounce and reply pollers (which read INBOX) have seen it first. Flagged
 * mail and money/security/action-needed subjects never move. Each move is
 * logged with its Message-IDs, which find it again in the folder.
 */

type ImapTidyAccount = {
  id: string;
  user_id: string;
  workspace_id: string | null;
  email: string;
  smtp_config: SmtpConfig | null;
};
type ImapKey = "bounce" | "ooo" | "promo";

const DSN_SENDER_RX = /mailer-daemon|postmaster|mdaemon/i;
const DSN_SUBJECT_RX =
  /undeliver|returned mail|delivery status notification|delivery failure|failure notice|mail delivery|not delivered|could(n.t| not) be delivered|wasn.t delivered|delivery has failed|systems bounce|退信|tidak terkirim/i;
const AUTO_SENDER_RX = /no-?reply|donotreply|notifications?@|notify|alerts?@|newsletter|marketing|updates?@/i;
const KEEP_RX =
  /otp|verification|verifikasi|password|kata sandi|security|keamanan|sign-?in|login|action required|tindakan diperlukan|suspend|expire|kedaluwarsa|failed|gagal|payment|pembayaran|refund|receipt|struk|tender|pengadaan|lamar|lowongan|kandidat/i;

export function imapTidyKey(m: {
  from: string;
  subject: string;
  autoSubmitted: string | null;
  xAutoreply: string | null;
  precedence: string | null;
  listUnsubscribe: boolean;
}): ImapKey | null {
  if (DSN_SENDER_RX.test(m.from) || DSN_SUBJECT_RX.test(m.subject)) return "bounce";
  if (mentionsMoney(m.subject) || KEEP_RX.test(m.subject)) return null;
  if (isOutOfOffice(m)) return "ooo";
  if (m.listUnsubscribe || AUTO_SENDER_RX.test(m.from)) return "promo";
  return null;
}

const headerValue = (raw: string, name: string): string | null =>
  raw.match(new RegExp(`^${name}:\\s*(.*)$`, "im"))?.[1]?.trim() || null;

/** Moves what can go; `sinceDays` omitted = the whole inbox (backlog). */
export async function tidyImap(
  admin: SupabaseClient,
  account: ImapTidyAccount,
  sinceDays?: number,
): Promise<number> {
  const cfg = account.smtp_config;
  if (!cfg) return 0;
  const client = imapClient(account.email, cfg, decrypt(cfg.password_encrypted));
  await client.connect();
  const moved: Record<ImapKey, { uids: number[]; ids: string[] }> = {
    bounce: { uids: [], ids: [] },
    ooo: { uids: [], ids: [] },
    promo: { uids: [], ids: [] },
  };
  try {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const before = new Date(Date.now() - 864e5);
      const query = sinceDays ? { before, since: new Date(Date.now() - sinceDays * 864e5) } : { before };
      const uids = (await client.search(query, { uid: true })) || [];
      if (uids.length === 0) return 0;
      for await (const msg of client.fetch(
        uids,
        { uid: true, envelope: true, flags: true, headers: ["list-unsubscribe", "auto-submitted", "x-autoreply", "precedence"] },
        { uid: true },
      )) {
        if (msg.flags?.has("\\Flagged")) continue;
        const raw = msg.headers?.toString("utf8") ?? "";
        const key = imapTidyKey({
          from: (msg.envelope?.from?.[0]?.address ?? "").toLowerCase(),
          subject: msg.envelope?.subject ?? "",
          autoSubmitted: headerValue(raw, "auto-submitted"),
          xAutoreply: headerValue(raw, "x-autoreply"),
          precedence: headerValue(raw, "precedence"),
          listUnsubscribe: /^list-unsubscribe:/im.test(raw),
        });
        if (!key) continue;
        moved[key].uids.push(msg.uid);
        if (msg.envelope?.messageId) moved[key].ids.push(msg.envelope.messageId);
      }
      for (const key of Object.keys(moved) as ImapKey[]) {
        const { uids: list } = moved[key];
        if (list.length === 0) continue;
        const folder = TIDY_LABELS[key].name.split("/");
        await client.mailboxCreate(folder).catch(() => {}); // already there
        const path = (await client.list()).find((b) => b.path.endsWith(folder.join(b.delimiter)))?.path;
        if (!path) throw new Error(`folder ${folder.join("/")} not found`);
        if (key === "bounce") await client.messageFlagsAdd(list, ["\\Seen"], { uid: true });
        await client.messageMove(list, path, { uid: true });
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }

  let total = 0;
  for (const key of Object.keys(moved) as ImapKey[]) {
    const { uids, ids } = moved[key];
    if (uids.length === 0) continue;
    const { error } = await admin.from("activity_log").insert({
      user_id: account.user_id,
      workspace_id: account.workspace_id,
      activity_type: "inbox_tidied",
      entity_type: "email_account",
      entity_id: account.id,
      metadata: { rule: key, count: uids.length, message_ids: ids, imap: true },
    });
    if (error) throw new Error(`log: ${error.message}`);
    total += uids.length;
  }
  return total;
}
