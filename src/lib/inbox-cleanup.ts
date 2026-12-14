import { google, type gmail_v1 } from "googleapis";
import type { SupabaseClient } from "@supabase/supabase-js";
import { decryptToken, encryptToken, refreshAccessToken } from "@/lib/gmail";
import { archiveMessages, ensureTidyLabels, type TidyLabelIds } from "@/lib/inbox-tidy";
import { ownRowsFilter } from "@/lib/reply-detector";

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
export const BACKLOG_QUERIES = {
  bounce: `in:inbox from:(mailer-daemon OR postmaster OR mdaemon) ${GUARD}`,
  // Ads, social and app notifications. Gmail's "important" marker, money
  // words, security/action-needed/outage subjects, hiring mail (crew
  // sign-ups, job applicants) and messages from people relayed by LinkedIn
  // (subject-based: messages-noreply@ also sends the "you may know" spam) keep a
  // message in the inbox: better one that slips through than a lost invoice
  // or OTP. Updates wait a day first.
  promo: `in:inbox -is:important ${GUARD} -subject:{"sent you a message" "new message" "waiting for your response" "messages to" "mengirimi anda pesan" "pesan baru" "menunggu balasan" down otp "verification code" "kode verifikasi" password "kata sandi" "security alert" keamanan "sign-in" login "tindakan diperlukan" "action required" failed gagal penuh expire expired kedaluwarsa suspend diblokir "berhenti menerima" "freelance crew" lamar melamar pelamar kandidat lowongan applicant application rekrutmen} ({category:promotions category:social} OR (category:updates older_than:1d -{invoice tagihan pembayaran payment transfer pesanan order booking kwitansi faktur receipt struk "bukti bayar" refund}))`,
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
  return total;
}
