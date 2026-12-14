import { google, type gmail_v1 } from "googleapis";
import type { SupabaseClient } from "@supabase/supabase-js";
import { decryptToken, encryptToken, refreshAccessToken } from "@/lib/gmail";
import { archiveMessages, ensureTidyLabels, type TidyLabelIds } from "@/lib/inbox-tidy";
import { ownRowsFilter } from "@/lib/reply-detector";
import { isOutOfOffice } from "@/lib/ooo";

/**
 * One-off "Beresin Inbox" for the pile that built up before the pollers
 * started tidying (see inbox-tidy.ts). Owner-triggered from Settings:
 * count → clean in time-boxed rounds → undo the whole run if needed.
 */

export type TidyAccount = {
  id: string;
  user_id: string;
  workspace_id: string | null;
  email: string;
  access_token_encrypted: string;
  refresh_token_encrypted: string;
  token_expires_at: string;
};

export const TIDY_ACCOUNT_COLUMNS =
  "id, user_id, workspace_id, email, access_token_encrypted, refresh_token_encrypted, token_expires_at";

// Never touch what the team starred or labelled, or our own outgoing mail.
const GUARD = "-is:starred has:nouserlabels -from:me";
// Automated senders are swept even when Gmail files them under Primary or
// marks them important: Apollo exports, old sign-in alerts and expired codes
// buried the mail that matters. After a day, so a fresh OTP stays visible.
// Money, hiring, LinkedIn person messages, tender/procurement, expiry,
// storage-full and action-needed subjects, and procurement portals, still
// keep a message in the inbox.
const AUTOMATED = `from:(noreply OR no-reply OR donotreply OR do-not-reply OR notifications OR notification OR notify OR alerts OR newsletter OR welcome OR updates OR marketing OR digest OR "support@apollo.io" OR "mail.apollo.io") -from:(procurement OR sourcing OR coupahost OR ariba OR vms OR eproc OR out-of-quota) older_than:1d -subject:{invoice tagihan pembayaran payment transfer pesanan order booking kwitansi faktur receipt struk "bukti bayar" refund "freelance crew" lamar melamar pelamar kandidat lowongan applicant application rekrutmen "sent you a message" "new message" "waiting for your response" "messages to" "mengirimi anda pesan" "pesan baru" "menunggu balasan" "action required" "tindakan diperlukan" expire expired expiration kedaluwarsa renew perpanjang suspend suspended diblokir failed gagal penuh tender pengadaan sourcing rfq rfp quotation "invitation to" undangan rekanan vendor "share request" "shared with you" membagikan "berhenti menerima" "tidak dapat lagi" "stop receiving" penyimpanan storage kuota quota dibatalkan cancelled canceled}`;
export const BACKLOG_QUERIES = {
  bounce: `in:inbox from:(mailer-daemon OR postmaster OR mdaemon) ${GUARD}`,
  // Ads, social and app notifications. Gmail's "important" marker, money
  // words, security/action-needed/outage subjects, hiring mail (crew
  // sign-ups, job applicants) and messages from people relayed by LinkedIn
  // (subject-based: messages-noreply@ also sends the "you may know" spam) keep a
  // message in the inbox: better one that slips through than a lost invoice
  // or OTP. Updates wait a day first.
  promo: `in:inbox ${GUARD} ((-is:important -subject:{"sent you a message" "new message" "waiting for your response" "messages to" "mengirimi anda pesan" "pesan baru" "menunggu balasan" down otp "verification code" "kode verifikasi" password "kata sandi" "security alert" keamanan "sign-in" login "tindakan diperlukan" "action required" failed gagal penuh expire expired kedaluwarsa suspend diblokir "berhenti menerima" "freelance crew" lamar melamar pelamar kandidat lowongan applicant application rekrutmen} ({category:promotions category:social} OR (category:updates older_than:1d -{invoice tagihan pembayaran payment transfer pesanan order booking kwitansi faktur receipt struk "bukti bayar" refund}))) OR (${AUTOMATED}))`,
  ooo: `in:inbox subject:("automatic reply" OR "auto reply" OR autoreply OR "auto-reply" OR "out of office" OR "balasan otomatis" OR "sedang cuti" OR "tidak di kantor" OR "di luar kantor" OR "annual leave" OR "on leave") -subject:(invoice OR tagihan OR pembayaran OR pesanan OR order OR booking) ${GUARD}`,
} as const;
type BacklogKey = keyof typeof BACKLOG_QUERIES;

const HOT_CLASSES = new Set(["interested", "question"]);
const NEGATIVE_CLASSES = ["not_interested", "unsubscribe_request"];
// Counting stops here; the clean step itself has no cap.
const COUNT_CAP = 10_000;

export async function gmailClient(
  admin: SupabaseClient,
  account: TidyAccount,
): Promise<gmail_v1.Gmail> {
  let token: string;
  if (new Date(account.token_expires_at).getTime() - Date.now() > 60_000) {
    token = decryptToken(account.access_token_encrypted);
  } else {
    const refreshed = await refreshAccessToken(account.refresh_token_encrypted);
    await admin
      .from("email_accounts")
      .update({
        access_token_encrypted: encryptToken(refreshed.access_token),
        token_expires_at: refreshed.expires_at.toISOString(),
      })
      .eq("id", account.id);
    token = refreshed.access_token;
  }
  const oauth = new google.auth.OAuth2();
  oauth.setCredentials({ access_token: token });
  return google.gmail({ version: "v1", auth: oauth });
}

async function listIds(gmail: gmail_v1.Gmail, q: string, max: number): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const { data } = await gmail.users.messages.list({
      userId: "me",
      q,
      maxResults: Math.min(500, max - ids.length),
      pageToken,
    });
    for (const m of data.messages ?? []) if (m.id) ids.push(m.id);
    pageToken = data.nextPageToken ?? undefined;
  } while (pageToken && ids.length < max);
  return ids;
}

/** Replies still waiting for an answer, as the in-app inbox counts them. */
async function waitingReplies(admin: SupabaseClient, account: TidyAccount) {
  if (!account.workspace_id) return [];
  const { data, error } = await admin
    .from("campaign_recipients")
    .select("gmail_thread_id, reply_classification")
    .or(await ownRowsFilter(admin, account))
    .eq("status", "replied")
    .is("handled_at", null)
    .not("gmail_thread_id", "is", null)
    .or(`reply_classification.is.null,reply_classification.not.in.(${NEGATIVE_CLASSES.join(",")})`)
    .limit(500);
  if (error) throw new Error(error.message);
  const byThread = new Map<string, boolean>();
  for (const r of data as Array<{ gmail_thread_id: string; reply_classification: string | null }>) {
    byThread.set(
      r.gmail_thread_id,
      byThread.get(r.gmail_thread_id) || HOT_CLASSES.has(r.reply_classification ?? ""),
    );
  }
  return [...byThread].map(([threadId, hot]) => ({ threadId, hot }));
}

const AUTO_SENDER_RX =
  /(^|[.+_-])(no-?reply|donotreply|do-not-reply|notifications?|notify|alerts?|newsletter|mailer-daemon|postmaster)([.+_-]|@)/i;
const OPPORTUNITY_RX =
  /tender|pengadaan|\brfq\b|\brfp\b|request for quotation|invitation to (bid|quote)|permintaan penawaran|minta penawaran|pendaftaran vendor|vendor registration|catering service provider/i;

// Cold sales pitches typed by people (suppliers, web agencies, job boards'
// sales reps). No AI: a thread we never wrote in that offers something (by
// subject, opening line or a known sales platform), unless it is a reply,
// a tender, reads like a client asking, or answers our own offer (prospects
// sometimes start a new thread for that). Gmail narrows the list; isPitch()
// decides.
export const PITCH_QUERY = `in:inbox -from:me -is:starred -category:promotions -category:social (subject:(penawaran OR "kerja sama" OR kerjasama OR partnership OR supplier OR pemasok OR pasokan OR website OR aplikasi OR optimasi OR "cuci gudang" OR cuci_gudang OR katalog OR award OR penghargaan OR "khusus customer") OR from:(jobstreet.com OR glints.com OR mekari.com) OR "kami menawarkan" OR "ingin menawarkan" OR "award magazine" OR "bagian procurement")`;
const PITCH_SUBJECT_RX =
  /penawaran|kerja ?sama|partnership|supplier|pemasok|pasokan|website|aplikasi|optimasi|cuci.?gudang|katalog|award|penghargaan|khusus customer/i;
const PITCH_SENDER_RX = /@(jobstreet\.com|glints\.com|mekari\.com)$/i;
const PITCH_OPENER_RX = /kami menawarkan|ingin menawarkan|award magazine|bagian procurement/i;
const CLIENT_SUBJECT_RX =
  /\bre:|permintaan|minta|request|inquiry|enquiry|tanya|quotation|\brfq\b|pesan|booking|sewa|harga|price|acara|event|wedding|pernikahan|gathering|tender|pengadaan/i;
const ANSWERS_US_RX =
  /terima ?kasih atas|menanggapi|tertarik|interested|ingin (memesan|pesan)|mau pesan|membutuhkan (jasa )?(catering|katering|photobooth)/i;

export function isPitch(subject: string, snippet: string, from: string): boolean {
  if (CLIENT_SUBJECT_RX.test(subject) || OPPORTUNITY_RX.test(subject) || ANSWERS_US_RX.test(snippet)) return false;
  return PITCH_SUBJECT_RX.test(subject) || PITCH_SENDER_RX.test(from) || PITCH_OPENER_RX.test(snippet);
}

const headerOf = (m: gmail_v1.Schema$Message, name: string) =>
  m.payload?.headers?.find((h) => h.name?.toLowerCase() === name)?.value ?? "";
const addressOf = (from: string) => from.replace(/.*</, "").replace(/>.*/, "").trim();

/** Inbox message ids of pitch threads from the last `days` days. */
export async function findPitches(gmail: gmail_v1.Gmail, days: number): Promise<string[]> {
  const { data } = await gmail.users.threads.list({ userId: "me", q: `${PITCH_QUERY} newer_than:${days}d`, maxResults: 500 });
  const ids: string[] = [];
  const threads = (data.threads ?? []).flatMap((t) => (t.id ? [t.id] : []));
  for (let i = 0; i < threads.length; i += 5) {
    await Promise.all(
      threads.slice(i, i + 5).map(async (id) => {
        const { data: t } = await gmail.users.threads.get({ userId: "me", id, format: "metadata", metadataHeaders: ["From", "Subject"] });
        const msgs = (t.messages ?? []).filter((m) => !m.labelIds?.includes("DRAFT"));
        const first = msgs[0];
        // We wrote in it, or someone starred/labelled it: not a cold pitch.
        if (!first || msgs.some((m) => m.labelIds?.some((l) => l === "SENT" || l === "STARRED" || l.startsWith("Label_")))) return;
        if (!isPitch(headerOf(first, "subject"), first.snippet ?? "", addressOf(headerOf(first, "from")))) return;
        for (const m of msgs) if (m.id && m.labelIds?.includes("INBOX")) ids.push(m.id);
      }),
    );
  }
  return ids;
}

/**
 * Mail outside campaigns waits for an answer too (a client writing in, a
 * thread the team started by hand, a tender invite) but only campaign
 * replies got "Perlu Dibalas". No AI: a thread we took part in whose last
 * message is from a person, or an inbound tender/RFQ. Threads labelled
 * "Perlu Dibalas" whose last message is ours move to "Sudah Dibalas".
 * Returns the newly labelled thread ids (for undo).
 */
export async function labelWaitingThreads(
  gmail: gmail_v1.Gmail,
  labels: TidyLabelIds,
  days: number,
): Promise<string[]> {
  // "Sudah Dibalas" is not final: a new message from them makes it wait again.
  const ours = new Set(Object.values(labels).filter((l) => l !== labels.answered));
  const head = (m: gmail_v1.Schema$Message, name: string) =>
    m.payload?.headers?.find((h) => h.name?.toLowerCase() === name)?.value ?? "";
  const getThread = (id: string) =>
    gmail.users.threads
      .get({ userId: "me", id, format: "metadata", metadataHeaders: ["From", "Subject", "List-Unsubscribe", "Auto-Submitted", "X-Autoreply", "Precedence"] })
      .then((r) => (r.data.messages ?? []).filter((m) => !m.labelIds?.includes("DRAFT")));
  const inBatches = async (ids: string[], fn: (id: string) => Promise<void>) => {
    for (let i = 0; i < ids.length; i += 5) await Promise.all(ids.slice(i, i + 5).map((id) => fn(id).catch(() => {})));
  };

  const { data: listed } = await gmail.users.threads.list({
    userId: "me",
    q: `in:inbox -from:me newer_than:${days}d -category:promotions -category:social`,
    maxResults: 200,
  });
  const hot: string[] = [];
  await inBatches((listed.threads ?? []).flatMap((t) => (t.id ? [t.id] : [])), async (id) => {
    const msgs = await getThread(id);
    const last = msgs.at(-1);
    if (!last || last.labelIds?.includes("SENT")) return;
    if (msgs.some((m) => m.labelIds?.some((l) => ours.has(l)))) return; // already sorted
    const from = head(last, "from").replace(/.*</, "").replace(/>.*/, "").trim();
    if (AUTO_SENDER_RX.test(from) || head(last, "list-unsubscribe")) return;
    const auto = isOutOfOffice({
      subject: head(last, "subject"),
      autoSubmitted: head(last, "auto-submitted"),
      xAutoreply: head(last, "x-autoreply"),
      precedence: head(last, "precedence"),
    });
    if (auto) return;
    // Campaign threads (our sends carry List-Unsubscribe) belong to the reply
    // detector and the in-app inbox, which may have marked them handled.
    if (msgs.some((m) => m.labelIds?.includes("SENT") && head(m, "list-unsubscribe"))) return;
    const tookPart = msgs.some((m) => m.labelIds?.includes("SENT"));
    if (!tookPart && !OPPORTUNITY_RX.test(head(msgs[0], "subject"))) return;
    await gmail.users.threads.modify({
      userId: "me",
      id,
      requestBody: { addLabelIds: [labels.hot], removeLabelIds: [labels.answered] },
    });
    hot.push(id);
  });

  const { data: waiting } = await gmail.users.threads.list({ userId: "me", labelIds: [labels.hot], maxResults: 200 });
  await inBatches((waiting.threads ?? []).flatMap((t) => (t.id ? [t.id] : [])), async (id) => {
    const last = (await getThread(id)).at(-1);
    if (!last?.labelIds?.includes("SENT")) return;
    await gmail.users.threads.modify({
      userId: "me",
      id,
      requestBody: { addLabelIds: [labels.answered], removeLabelIds: [labels.hot] },
    });
  });
  return hot;
}

export type BacklogCounts = { bounce: number; ooo: number; promo: number; waiting: number; capped: boolean };

export async function countBacklog(
  admin: SupabaseClient,
  account: TidyAccount,
): Promise<BacklogCounts> {
  const gmail = await gmailClient(admin, account);
  const [bounce, ooo, promo, waiting] = await Promise.all([
    listIds(gmail, BACKLOG_QUERIES.bounce, COUNT_CAP),
    listIds(gmail, BACKLOG_QUERIES.ooo, COUNT_CAP),
    listIds(gmail, BACKLOG_QUERIES.promo, COUNT_CAP),
    waitingReplies(admin, account),
  ]);
  return {
    bounce: bounce.length,
    ooo: ooo.length,
    promo: promo.length,
    waiting: waiting.length,
    capped: [bounce, ooo, promo].some((l) => l.length >= COUNT_CAP),
  };
}

export type CleanRound = { done: boolean; archived: number; labelled: number };

/**
 * One time-boxed round. Archived messages leave `in:inbox`, so every round
 * simply re-lists from the top; the client calls again until done. Each
 * round logs what it touched under runId so the run can be undone.
 */
export async function cleanBacklogRound(
  admin: SupabaseClient,
  account: TidyAccount,
  runId: string,
  deadlineMs: number,
): Promise<CleanRound> {
  const gmail = await gmailClient(admin, account);
  const labels = await ensureTidyLabels(gmail);
  const touched: Record<BacklogKey, string[]> = { bounce: [], ooo: [], promo: [] };
  const total = () => touched.bounce.length + touched.ooo.length + touched.promo.length;
  let done = true;

  const log = (extra: Record<string, unknown> = {}) =>
    admin.from("activity_log").insert({
      user_id: account.user_id,
      workspace_id: account.workspace_id,
      activity_type: "inbox_tidied",
      entity_type: "email_account",
      entity_id: account.id,
      metadata: {
        rule: "backlog",
        run_id: runId,
        count: total(),
        ...touched,
        ...extra,
      },
    });

  outer: for (const key of Object.keys(BACKLOG_QUERIES) as BacklogKey[]) {
    const seen = new Set<string>();
    for (;;) {
      if (Date.now() > deadlineMs) {
        done = false;
        break outer;
      }
      const ids = (await listIds(gmail, BACKLOG_QUERIES[key], 1000)).filter((id) => !seen.has(id));
      // Nothing new: finished, or Gmail kept listing what we just archived.
      if (ids.length === 0) break;
      await archiveMessages(gmail, labels, key, ids);
      for (const id of ids) seen.add(id);
      touched[key].push(...ids);
    }
  }

  const hotThreads: string[] = [];
  if (done) {
    const waiting = await waitingReplies(admin, account);
    for (let i = 0; i < waiting.length; i += 8) {
      await Promise.all(
        waiting.slice(i, i + 8).map(async (w) => {
          await gmail.users.threads
            .modify({
              userId: "me",
              id: w.threadId,
              requestBody: {
                addLabelIds: w.hot ? [labels.hot, "STARRED", "IMPORTANT"] : [labels.hot],
              },
            })
            .then(() => hotThreads.push(w.threadId))
            .catch(() => {}); // thread gone from this mailbox
        }),
      );
    }
    hotThreads.push(...(await labelWaitingThreads(gmail, labels, 90)));
    const pitches = await findPitches(gmail, 365);
    if (pitches.length) {
      await archiveMessages(gmail, labels, "promo", pitches);
      touched.promo.push(...pitches);
    }
  }

  const archived = total();
  if (archived > 0 || hotThreads.length > 0) {
    const { error } = await log({ hot: hotThreads });
    if (error) throw new Error(`log: ${error.message}`);
  }
  return { done, archived, labelled: hotThreads.length };
}

type RunRow = {
  id: string;
  created_at: string;
  metadata: { run_id: string; count: number; hot?: string[]; undone_at?: string } & Partial<Record<BacklogKey, string[]>>;
};

/** The newest backlog run of this mailbox that hasn't been undone. */
export async function lastBacklogRun(
  db: SupabaseClient,
  accountId: string,
): Promise<{ runId: string; at: string; archived: number; rows: RunRow[] } | null> {
  const { data, error } = await db
    .from("activity_log")
    .select("id, created_at, metadata")
    .eq("activity_type", "inbox_tidied")
    .eq("entity_id", accountId)
    .eq("metadata->>rule", "backlog")
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as RunRow[];
  const first = rows[0];
  if (!first || first.metadata.undone_at) return null;
  const run = rows.filter((r) => r.metadata.run_id === first.metadata.run_id);
  return {
    runId: first.metadata.run_id,
    at: first.created_at,
    archived: run.reduce((n, r) => n + (r.metadata.count ?? 0), 0),
    rows: run,
  };
}

/** Put every message of the last run back in the inbox and drop our labels. */
export async function undoLastBacklogRun(
  admin: SupabaseClient,
  account: TidyAccount,
): Promise<number> {
  const run = await lastBacklogRun(admin, account.id);
  if (!run) return 0;
  const gmail = await gmailClient(admin, account);
  const labels = await ensureTidyLabels(gmail);
  const hot = run.rows.flatMap((r) => r.metadata.hot ?? []);
  const restore = async (ids: string[], label: string) => {
    for (let i = 0; i < ids.length; i += 1000) {
      await gmail.users.messages.batchModify({
        userId: "me",
        requestBody: { ids: ids.slice(i, i + 1000), addLabelIds: ["INBOX"], removeLabelIds: [label] },
      });
    }
  };
  let restored = 0;
  for (const key of Object.keys(BACKLOG_QUERIES) as BacklogKey[]) {
    const ids = run.rows.flatMap((r) => r.metadata[key] ?? []);
    await restore(ids, labels[key]);
    restored += ids.length;
  }
  // Stars are left alone: some may have been the team's own.
  for (const id of hot) {
    await gmail.users.threads
      .modify({ userId: "me", id, requestBody: { removeLabelIds: [labels.hot] } })
      .catch(() => {});
  }
  const undoneAt = new Date().toISOString();
  for (const r of run.rows) {
    const { error } = await admin
      .from("activity_log")
      .update({ metadata: { ...r.metadata, undone_at: undoneAt } })
      .eq("id", r.id);
    if (error) throw new Error(error.message);
  }
  return restored;
}

/**
 * New mail leaves the inbox under the same guards as the backlog: bounces
 * on any bounce-poller tick that saw one, everything at 07:00 WIB (see the
 * bounce-poller route). Only the last 3 days (one missed day is caught up),
 * so mail the owner put back with "Kembalikan" is not archived again.
 */
export async function tidyInbox(
  admin: SupabaseClient,
  account: TidyAccount,
  keys: BacklogKey[] = Object.keys(BACKLOG_QUERIES) as BacklogKey[],
): Promise<number> {
  const gmail = await gmailClient(admin, account);
  let labels: TidyLabelIds | null = null;
  let total = 0;
  for (const key of keys) {
    const ids = await listIds(gmail, `${BACKLOG_QUERIES[key]} newer_than:3d`, 1000);
    if (ids.length === 0) continue;
    labels ??= await ensureTidyLabels(gmail);
    await archiveMessages(gmail, labels, key, ids);
    const { error } = await admin.from("activity_log").insert({
      user_id: account.user_id,
      workspace_id: account.workspace_id,
      activity_type: "inbox_tidied",
      entity_type: "email_account",
      entity_id: account.id,
      metadata: { rule: key, count: ids.length, message_ids: ids },
    });
    if (error) throw new Error(`log: ${error.message}`);
    total += ids.length;
  }
  // Daily full pass only; the bounce-only tick stays cheap.
  if (keys.length === Object.keys(BACKLOG_QUERIES).length) {
    labels ??= await ensureTidyLabels(gmail);
    await labelWaitingThreads(gmail, labels, 3);
    const pitches = await findPitches(gmail, 3);
    if (pitches.length) {
      await archiveMessages(gmail, labels, "promo", pitches);
      const { error } = await admin.from("activity_log").insert({
        user_id: account.user_id,
        workspace_id: account.workspace_id,
        activity_type: "inbox_tidied",
        entity_type: "email_account",
        entity_id: account.id,
        metadata: { rule: "promo", count: pitches.length, message_ids: pitches },
      });
      if (error) throw new Error(`log: ${error.message}`);
      total += pitches.length;
    }
  }
  return total;
}
