import { google, type gmail_v1 } from "googleapis";
import type { SupabaseClient } from "@supabase/supabase-js";
import { decryptToken, encryptToken, refreshAccessToken } from "@/lib/gmail";
import { fetchRecentInbox, type SmtpConfig } from "@/lib/imap-smtp";
import { archiveMessages, ensureTidyLabels, hasManualMark } from "@/lib/inbox-tidy";

// Gmail search filter for bounce / DSN messages. Covers Google, Microsoft
// Office 365, and most SMTP-RFC-3464 bounce flavours we've seen in the wild.
// Note: no bare "spam" subject term — it matches ordinary human mail that
// merely mentions spam (e.g. "your email went to my spam folder") and would
// wrongly hard-bounce a live contact. Real spam-block DSNs are caught by
// "message blocked" + the mailer-daemon/postmaster senders.
// MDaemon and gateway quarantine notices (e.g. "Email has been quarantined"
// from noreply@) don't come from mailer-daemon/postmaster, hence the extras.
const BOUNCE_FILTER =
  "(from:mailer-daemon OR from:postmaster OR from:mdaemon OR subject:(undeliverable OR undelivered OR quarantined OR \"address not found\" OR \"delivery status\" OR \"delivery incomplete\" OR \"delivery has failed\" OR \"failure notice\" OR \"returned mail\" OR \"message blocked\" OR \"not delivered\" OR \"couldn't be delivered\" OR \"could not be delivered\")) in:inbox";
// Routine window. The poller runs every 30 min and a processed bounce is
// never re-matched, so re-reading a whole week each run only burned the
// function's time budget. Pass a longer window to catch up after downtime.
export const DEFAULT_BOUNCE_WINDOW_DAYS = 2;

const MAX_BOUNCES_PER_RUN = 50;
const BOUNCE_LOOKBACK_DAYS = 7;
// Prefetch full message bodies in parallel before processing. Each get is
// I/O-bound, so concurrency near-linearly cuts wall-clock — and therefore
// Vercel's Provisioned Memory bill. Gmail per-user quota easily absorbs 8.
const FETCH_CONCURRENCY = 8;
// If this many contacts at the same domain hard-bounce within the lookback,
// AND the bounce rate at that domain crosses DOMAIN_BLOCK_RATE, auto-archive
// every other contact at that domain too.
const DOMAIN_BLOCK_THRESHOLD = 3;
// Bounces / total-contacts-at-domain must exceed this. Stops a few bad
// addresses at @microsoft.com from poisoning the whole domain.
const DOMAIN_BLOCK_RATE = 0.5;

// Free / consumer email providers. Auto-block at the domain level here
// would torch tons of legitimate inboxes — if @gmail.com bounces three
// times that says nothing about every other gmail user. We still archive
// the individual contacts that bounced, just never the whole domain.
//
// Sources: keep this conservative — when in doubt add the domain. Easier
// to remove later than to recover from a 14k-contact incident.
const PUBLIC_EMAIL_DOMAINS = new Set<string>([
  // Google
  "gmail.com",
  "googlemail.com",
  // Microsoft
  "outlook.com",
  "hotmail.com",
  "hotmail.co.uk",
  "hotmail.co.id",
  "live.com",
  "msn.com",
  // Yahoo
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.co.id",
  "yahoo.co.jp",
  "yahoo.fr",
  "yahoo.de",
  "ymail.com",
  "rocketmail.com",
  // Apple
  "icloud.com",
  "me.com",
  "mac.com",
  // AOL / Verizon
  "aol.com",
  "aol.co.uk",
  // Privacy-first providers
  "protonmail.com",
  "proton.me",
  "pm.me",
  "tutanota.com",
  "tutanota.de",
  "tuta.io",
  // Generic / legacy
  "mail.com",
  "gmx.com",
  "gmx.net",
  "gmx.de",
  "zoho.com",
  // Russian / Eastern European
  "yandex.com",
  "yandex.ru",
  "mail.ru",
  "rambler.ru",
  // Asian
  "naver.com",
  "163.com",
  "qq.com",
  "126.com",
  "sina.com",
  "sina.cn",
  // European ISPs
  "web.de",
  "t-online.de",
  "freenet.de",
  "libero.it",
  "virgilio.it",
  "orange.fr",
  "free.fr",
  "wanadoo.fr",
  "laposte.net",
  "bluewin.ch",
  "telkomsel.net",
  // Indonesian
  "telkom.net",
  "plasa.com",
  // Education / org defaults that act like consumer pools
  "students.kemenag.go.id",
]);

function isPublicEmailDomain(domain: string): boolean {
  return PUBLIC_EMAIL_DOMAINS.has(domain.toLowerCase());
}

type EmailAccountRow = {
  id: string;
  user_id: string;
  email: string;
  provider?: string | null;
  smtp_config?: SmtpConfig | null;
  access_token_encrypted: string;
  refresh_token_encrypted: string;
  token_expires_at: string;
  inbox_tidy?: boolean | null;
};

export type BouncePollResult = {
  account_email: string;
  scanned: number;
  bounces_recorded: number;
  hard: number;
  soft: number;
  blocked: number;
  spam: number;
  contacts_archived: number;
  domains_blocked: number;
  /** Bounce messages labelled "ColdReach/5 Bounce" and moved out of the inbox. */
  archived: number;
  errors: string[];
};

type BounceType = "hard" | "soft" | "block" | "spam";

type BounceMessage = {
  id: string;
  subject: string;
  body: string;
  /** Values to match against campaign_recipients.gmail_thread_id. */
  threadIds: string[];
  /** Sender address and Gmail labels — Gmail only, for the archive guard. */
  from?: string;
  labelIds?: string[];
};
type FetchedBounce = BounceMessage | { id: string; error: string };

async function getFreshToken(
  admin: SupabaseClient,
  account: EmailAccountRow,
): Promise<string> {
  const expiresAt = new Date(account.token_expires_at);
  const now = new Date();
  if (expiresAt.getTime() - now.getTime() > 60_000) {
    return decryptToken(account.access_token_encrypted);
  }
  const refreshed = await refreshAccessToken(account.refresh_token_encrypted);
  await admin
    .from("email_accounts")
    .update({
      access_token_encrypted: encryptToken(refreshed.access_token),
      token_expires_at: refreshed.expires_at.toISOString(),
    })
    .eq("id", account.id);
  return refreshed.access_token;
}

function decodeBase64Url(s: string): string {
  const normalized = s.replace(/-/g, "+").replace(/_/g, "/");
  try {
    return Buffer.from(normalized, "base64").toString("utf8");
  } catch {
    return "";
  }
}

function extractMessageText(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const p = payload as {
    mimeType?: string;
    body?: { data?: string };
    parts?: unknown[];
  };
  let out = "";
  if (p.body?.data) {
    out += decodeBase64Url(p.body.data) + "\n";
  }
  if (Array.isArray(p.parts)) {
    for (const part of p.parts) {
      out += extractMessageText(part);
    }
  }
  return out;
}

function extractHeaderValue(
  headers: Array<{ name?: string | null; value?: string | null }> | undefined,
  name: string,
): string {
  if (!headers) return "";
  const lower = name.toLowerCase();
  const h = headers.find((x) => x.name?.toLowerCase() === lower);
  return h?.value ?? "";
}

const EMAIL_RX = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

function extractBouncedEmails(body: string, accountEmail: string): string[] {
  const seen = new Set<string>();
  const lower = accountEmail.toLowerCase();

  // Prefer the canonical RFC-3464 line if present
  const finalRcpt = body.match(
    /Final-Recipient:\s*(?:rfc822;)?\s*([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i,
  );
  if (finalRcpt) {
    const addr = finalRcpt[1].toLowerCase();
    if (addr !== lower) seen.add(addr);
  }

  const all = body.match(EMAIL_RX) ?? [];
  for (const raw of all) {
    const addr = raw.toLowerCase();
    if (addr === lower) continue;
    if (addr.startsWith("mailer-daemon@")) continue;
    if (addr.startsWith("postmaster@")) continue;
    if (addr.startsWith("noreply@")) continue;
    if (addr.startsWith("no-reply@")) continue;
    seen.add(addr);
  }
  return Array.from(seen);
}

// Classify the bounce by scanning subject + body for known phrases.
// Order matters: more specific signals first.
function classifyBounce(subject: string, body: string): BounceType {
  const blob = `${subject}\n${body}`.toLowerCase();

  // Spam complaints
  if (
    /\b(spam complaint|abuse report|feedback loop|marked as spam|reported as spam)\b/.test(
      blob,
    )
  ) {
    return "spam";
  }

  // Active blocks (policy / sender reputation / blacklist / quarantine)
  if (
    /\b(message blocked|blocked due to|policy violation|5\d\d[ -]5\.7\.\d|access denied|blacklisted|recipient rejected by .* policy|quarantined|connection refused|only accepts messages from people in its organi[sz]ation|allowed senders list)\b/.test(
      blob,
    )
  ) {
    return "block";
  }

  // Hard bounces — recipient definitely doesn't exist
  if (
    /\b(address not found|user unknown|no such user|recipient not found|does not exist|invalid recipient|no mailbox|address rejected|account that you tried to reach does not exist|550[ -]5\.1\.1|couldn't be delivered|could not be delivered)\b/.test(
      blob,
    )
  ) {
    return "hard";
  }

  // Soft / deferred: temporary problems. SMTP reply codes (451/452/421) must
  // appear as standalone codes (leading whitespace + trailing space/dash/colon)
  // so version strings and incidental numbers in a quoted body don't match; the
  // enhanced status form 4.x.x is already specific enough on its own.
  if (
    /\b(mailbox full|over quota|temporarily (deferred|unavailable)|try again later|greylisted)\b/.test(
      blob,
    ) ||
    /4\.\d\.\d/.test(blob) ||
    /(?:^|\s)(?:451|452|421)(?:[ \-:]|$)/.test(blob)
  ) {
    return "soft";
  }

  // Microsoft "Undeliverable" without specifics — usually hard
  if (/\bundeliverable\b/.test(blob)) return "hard";

  // Google "Address not found" subject
  if (/\baddress not found\b/.test(blob)) return "hard";

  // Ambiguous DSN → "soft". Every type suppresses the address; the label
  // only matters for the domain-block check, which counts hard bounces.
  return "soft";
}

function domainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).toLowerCase() : "";
}

// Mark all pending queue_recipients pointing at a contact as 'skipped'.
// Saves the cron from waking up to discover the contact is bounced.
async function cleanupPendingQueueRecipients(
  admin: SupabaseClient,
  contactIds: string[],
): Promise<void> {
  if (contactIds.length === 0) return;
  await admin
    .from("queue_recipients")
    .update({ status: "skipped" })
    .in("contact_id", contactIds)
    .eq("status", "pending");
}

// If the same domain produced >= DOMAIN_BLOCK_THRESHOLD hard bounces in the
// lookback window AND the bounce rate at that domain exceeds
// DOMAIN_BLOCK_RATE, archive every other contact at that domain. Catches
// dead domains and company-wide rejects without nuking gmail.com or a
// large enterprise where only a few seats are misconfigured.
async function maybeBlockDomain(
  admin: SupabaseClient,
  userId: string,
  domain: string,
): Promise<{
  archived: number;
  blocked: boolean;
  reason?: "public_provider" | "below_threshold" | "rate_too_low";
}> {
  if (!domain) return { archived: 0, blocked: false };

  // Hard guard: never auto-block free / consumer providers.
  if (isPublicEmailDomain(domain)) {
    return { archived: 0, blocked: false, reason: "public_provider" };
  }

  const cutoff = new Date(
    Date.now() - BOUNCE_LOOKBACK_DAYS * 24 * 3600 * 1000,
  ).toISOString();

  // Distinct bouncing contacts at this domain in the lookback.
  const { data: bouncingRows } = await admin
    .from("campaign_recipients")
    .select("contact_id")
    .eq("user_id", userId)
    .eq("bounce_type", "hard")
    .gte("bounced_at", cutoff)
    .ilike("contact_email", `%@${domain}`);
  const bouncingContactIds = new Set(
    (bouncingRows ?? []).map(
      (r) => (r as { contact_id: string }).contact_id,
    ),
  );
  const bouncingCount = bouncingContactIds.size;

  if (bouncingCount < DOMAIN_BLOCK_THRESHOLD) {
    return { archived: 0, blocked: false, reason: "below_threshold" };
  }

  // Total contacts at this domain (active + already-archived count toward
  // the denominator so a domain that's already mostly archived doesn't
  // get re-flagged).
  const { count: totalAtDomain } = await admin
    .from("contacts")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .is("deleted_at", null)
    .ilike("email", `%@${domain}`);

  const denom = totalAtDomain ?? 0;
  if (denom === 0) {
    return { archived: 0, blocked: false, reason: "below_threshold" };
  }

  const rate = bouncingCount / denom;
  if (rate < DOMAIN_BLOCK_RATE) {
    return { archived: 0, blocked: false, reason: "rate_too_low" };
  }

  // Archive every still-active contact at the domain. ilike catches case
  // variants (Gmail.COM etc.).
  const nowIso = new Date().toISOString();
  const { data: archived } = await admin
    .from("contacts")
    .update({
      status: "blocked",
      archived_at: nowIso,
      archive_reason: "domain_blocked",
    })
    .eq("user_id", userId)
    .ilike("email", `%@${domain}`)
    .is("archived_at", null)
    .select("id");

  return {
    archived: archived?.length ?? 0,
    blocked: true,
  };
}

/**
 * Scan the inbox for delivery-failure / DSN messages and:
 *  - classify each bounce (hard / soft / block / spam)
 *  - update campaign_recipients with status + bounce_type
 *  - bump contacts.bounce_count, archive on hard / repeat-soft / spam
 *  - cleanup pending queue_recipients for archived contacts
 *  - if a domain hits the block threshold, archive every contact at that domain
 */
export async function pollBouncesForAccount(
  admin: SupabaseClient,
  account: EmailAccountRow,
  windowDays: number = DEFAULT_BOUNCE_WINDOW_DAYS,
): Promise<BouncePollResult> {
  const result: BouncePollResult = {
    account_email: account.email,
    scanned: 0,
    bounces_recorded: 0,
    hard: 0,
    soft: 0,
    blocked: 0,
    spam: 0,
    contacts_archived: 0,
    domains_blocked: 0,
    archived: 0,
    errors: [],
  };

  let fetched: FetchedBounce[];
  let gmail: gmail_v1.Gmail | null = null;
  try {
    if (account.provider === "smtp" && account.smtp_config) {
      fetched = await fetchImapBounces(account.email, account.smtp_config, windowDays);
    } else {
      ({ gmail, fetched } = await fetchGmailBounces(admin, account, windowDays));
    }
  } catch (err) {
    result.errors.push(err instanceof Error ? err.message : "unknown");
    return result;
  }
  if (fetched.length === 0) return result;

  const cutoffIso = new Date(
    Date.now() - BOUNCE_LOOKBACK_DAYS * 24 * 3600 * 1000,
  ).toISOString();

  // Domains that just produced a fresh hard bounce — re-evaluate them at
  // the end so we don't repeatedly hit the same domain block check.
  const domainsToReevaluate = new Set<string>();
  // Contact ids freshly archived this run — used for queue cleanup batch.
  const archivedContactIds = new Set<string>();
  // Gmail DSNs that matched one of our recipients — safe to move out of the
  // inbox. Only real delivery-failure senders: a human writing "pesanan not
  // delivered" passes the search filter but never gets archived.
  const tidy = !!gmail && account.inbox_tidy !== false;
  const toArchive: Array<{ id: string; labelIds: string[] }> = [];
  const markArchivable = (b: BounceMessage) => {
    if (tidy && DSN_SENDER_RX.test(b.from ?? "")) {
      toArchive.push({ id: b.id, labelIds: b.labelIds ?? [] });
    }
  };

  for (const f of fetched) {
    result.scanned++;
    if ("error" in f) {
      result.errors.push(`messages.get ${f.id}: ${f.error}`);
      continue;
    }
    const m = { id: f.id };
    const { subject, body } = f;
    const threadId = f.threadIds[0] ?? null;
    if (!body) {
      // Diagnostic — most-likely-cause: image-only DSN we can't parse
      await admin.from("activity_log").insert({
        user_id: account.user_id,
        activity_type: "bounce_scan_skipped",
        entity_type: "gmail_message",
        metadata: {
          // entity_id is a uuid column; a Gmail id there made every insert fail.
          gmail_message_id: m.id,
          reason: "empty_body",
          subject: subject.slice(0, 200),
          gmail_thread_id: threadId,
        },
      });
      continue;
    }

    const bounceType = classifyBounce(subject, body);
    const bouncedEmails = extractBouncedEmails(body, account.email);

    // Strategy 1 (most reliable): Gmail threads bounces back into the same
    // thread as the original outgoing message. If we have a campaign_recipient
    // with that thread_id, link directly — no email parsing needed.
    type Hit = {
      id: string;
      contact_id: string;
      contact_email: string;
      workspace_id: string;
      status: string;
    };
    let hits: Hit[] | null = null;

    if (f.threadIds.length > 0) {
      const { data: byThread } = await admin
        .from("campaign_recipients")
        .select("id, contact_id, contact_email, workspace_id, status")
        .eq("user_id", account.user_id)
        .in("gmail_thread_id", f.threadIds)
        .in("status", ["sending", "sent", "opened", "replied"]);
      if (byThread && byThread.length > 0) {
        hits = byThread as Hit[];
      }
    }

    // Strategy 2: parse the bounce body for the failed recipient and look
    // them up by email. Case-insensitive (.in is exact match, so we
    // generate both the verbatim and lowercase forms — Postgres compares
    // them all in one shot).
    const variants = new Set<string>();
    for (const e of bouncedEmails) {
      variants.add(e);
      variants.add(e.toLowerCase());
    }
    if (!hits || hits.length === 0) {
      if (bouncedEmails.length === 0) {
        await admin.from("activity_log").insert({
          user_id: account.user_id,
          activity_type: "bounce_scan_skipped",
          entity_type: "gmail_message",
          metadata: {
            gmail_message_id: m.id,
            reason: "no_recipient_extracted",
            subject: subject.slice(0, 200),
            gmail_thread_id: threadId,
            body_snippet: body.slice(0, 240).replace(/\s+/g, " ").trim(),
          },
        });
        continue;
      }
      const { data: byEmail } = await admin
        .from("campaign_recipients")
        .select("id, contact_id, contact_email, workspace_id, status")
        .eq("user_id", account.user_id)
        .gte("created_at", cutoffIso)
        .in("contact_email", Array.from(variants))
        .in("status", ["sending", "sent", "opened", "replied"]);
      hits = (byEmail as Hit[] | null) ?? null;
    }

    if (!hits || hits.length === 0) {
      // Already recorded on an earlier run (the DSN is still in the inbox):
      // nothing to log, just tidy it away.
      if (tidy && (await alreadyBounced(admin, account.user_id, f.threadIds, [...variants]))) {
        markArchivable(f);
        continue;
      }
      // Fully exhausted — log so the user can audit what's slipping through.
      await admin.from("activity_log").insert({
        user_id: account.user_id,
        activity_type: "bounce_scan_skipped",
        entity_type: "gmail_message",
        metadata: {
          gmail_message_id: m.id,
          reason: "no_match",
          subject: subject.slice(0, 200),
          bounce_type: bounceType,
          extracted_emails: bouncedEmails.slice(0, 5),
          gmail_thread_id: threadId,
        },
      });
      continue;
    }

    markArchivable(f);
    const nowIso = new Date().toISOString();
    const errorSnippet = body.slice(0, 500).replace(/\s+/g, " ").trim();

    for (const hit of hits) {
      const row = hit as {
        id: string;
        contact_id: string;
        contact_email: string;
        workspace_id: string;
        status: string;
      };

      // Update campaign_recipients with bounce_type. Clear replied_at too
      // so the dashboard's "Recent Replies" stops showing a bounce that
      // was mistakenly classified as a reply by an earlier reply-poller
      // run (back when reply-detector didn't filter DSN senders).
      await admin
        .from("campaign_recipients")
        .update({
          status: "bounced",
          bounced_at: nowIso,
          bounce_type: bounceType,
          error_message: errorSnippet,
          replied_at: null,
          reply_classification: null,
        })
        .eq("id", row.id);

      // Update contact: increment counters, decide archive/status
      const { data: contactRow } = await admin
        .from("contacts")
        .select("bounce_count, archived_at, status")
        .eq("id", row.contact_id)
        .maybeSingle();

      const currentCount =
        (contactRow as { bounce_count?: number } | null)?.bounce_count ?? 0;
      const alreadyArchived = !!(
        contactRow as { archived_at?: string | null } | null
      )?.archived_at;
      const newCount = currentCount + 1;

      // Decide whether this bounce justifies an immediate archive
      let nextStatus: string | null = null;
      let archiveReason: string | null = null;
      if (bounceType === "hard") {
        nextStatus = "bounced";
        archiveReason = "hard_bounce";
      } else if (bounceType === "block") {
        nextStatus = "blocked";
        archiveReason = "domain_blocked";
      } else if (bounceType === "spam") {
        nextStatus = "blocked";
        archiveReason = "spam_complaint";
      } else {
        // Soft/deferred too: any failed delivery ends outreach to this
        // address in every workspace (owner's rule, 2026-09-29). Cold
        // outreach loses little by dropping one address; retrying a dead
        // one from another workspace costs reputation.
        nextStatus = "bounced";
        archiveReason = "soft_bounce";
      }

      const contactUpdate: Record<string, unknown> = {
        bounce_count: newCount,
        last_bounce_at: nowIso,
        last_bounce_type: bounceType,
      };
      if (nextStatus) contactUpdate.status = nextStatus;
      if (archiveReason && !alreadyArchived) {
        contactUpdate.archived_at = nowIso;
        contactUpdate.archive_reason = archiveReason;
      }
      await admin
        .from("contacts")
        .update(contactUpdate)
        .eq("id", row.contact_id);

      if (archiveReason && !alreadyArchived) {
        archivedContactIds.add(row.contact_id);
        result.contacts_archived++;
      }

      // Mirror to queue_recipients linked to this campaign_recipient
      await admin
        .from("queue_recipients")
        .update({ status: "bounced" })
        .eq("campaign_recipient_id", row.id);

      await admin.from("activity_log").insert({
        user_id: account.user_id,
        workspace_id: row.workspace_id,
        activity_type: "email_bounced",
        entity_type: "campaign_recipient",
        entity_id: row.id,
        metadata: {
          contact_email: row.contact_email,
          bounce_type: bounceType,
          bounce_count: newCount,
          archived: !!archiveReason && !alreadyArchived,
          bounce_snippet: errorSnippet.slice(0, 240),
        },
      });

      result.bounces_recorded++;
      if (bounceType === "hard") {
        result.hard++;
        domainsToReevaluate.add(domainOf(row.contact_email));
      } else if (bounceType === "soft") result.soft++;
      else if (bounceType === "block") result.blocked++;
      else if (bounceType === "spam") result.spam++;
    }
  }

  // Cleanup all pending queue_recipients for the freshly archived contacts —
  // saves the queue-runner from waking up only to skip them.
  if (archivedContactIds.size > 0) {
    await cleanupPendingQueueRecipients(admin, Array.from(archivedContactIds));
  }

  if (gmail && toArchive.length > 0) {
    try {
      const labels = await ensureTidyLabels(gmail);
      const ids = toArchive.filter((m) => !hasManualMark(m.labelIds, labels)).map((m) => m.id);
      await archiveMessages(gmail, labels, "bounce", ids);
      result.archived = ids.length;
      if (ids.length > 0) {
        await admin.from("activity_log").insert({
          user_id: account.user_id,
          activity_type: "inbox_tidied",
          entity_type: "email_account",
          entity_id: account.id,
          metadata: { rule: "bounce", count: ids.length, message_ids: ids },
        });
      }
    } catch (err) {
      result.errors.push(`tidy: ${err instanceof Error ? err.message : "unknown"}`);
    }
  }

  // Re-check each affected domain — block whole domain if threshold hit.
  for (const domain of domainsToReevaluate) {
    const r = await maybeBlockDomain(admin, account.user_id, domain);
    if (r.blocked) {
      result.domains_blocked++;
      result.contacts_archived += r.archived;
    }
  }

  return result;
}

async function fetchGmailBounces(
  admin: SupabaseClient,
  account: EmailAccountRow,
  windowDays: number,
): Promise<{ gmail: gmail_v1.Gmail; fetched: FetchedBounce[] }> {
  let accessToken: string;
  try {
    accessToken = await getFreshToken(admin, account);
  } catch (err) {
    throw new Error(`Token refresh: ${err instanceof Error ? err.message : "unknown"}`);
  }

  const oauth = new google.auth.OAuth2();
  oauth.setCredentials({ access_token: accessToken });
  const gmail = google.gmail({ version: "v1", auth: oauth });

  let messageList;
  try {
    messageList = await gmail.users.messages.list({
      userId: "me",
      q: `${BOUNCE_FILTER} newer_than:${windowDays}d`,
      maxResults: MAX_BOUNCES_PER_RUN,
    });
  } catch (err) {
    throw new Error(`messages.list: ${err instanceof Error ? err.message : "unknown"}`);
  }
  const messages = messageList.data.messages ?? [];

  // Prefetch all bounce message bodies in parallel. Without this, the
  // outer for-loop awaited each Gmail get sequentially — 50 × ~700ms = 35s
  // of wall-clock just to read the inbox, which Vercel bills as provisioned
  // memory the whole time.
  const fetched: FetchedBounce[] = [];
  for (let i = 0; i < messages.length; i += FETCH_CONCURRENCY) {
    const batch = messages.slice(i, i + FETCH_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (m): Promise<FetchedBounce | null> => {
        if (!m.id) return null;
        try {
          const full: { data: gmail_v1.Schema$Message } =
            await gmail.users.messages.get({
              userId: "me",
              id: m.id,
              format: "full",
            });
          return {
            id: m.id,
            subject: extractHeaderValue(
              full.data.payload?.headers ?? undefined,
              "Subject",
            ),
            // To/Cc too: quarantine notices are often addressed to both
            // sides and name the recipient only in the header.
            body: [
              extractMessageText(full.data.payload),
              extractHeaderValue(full.data.payload?.headers ?? undefined, "To"),
              extractHeaderValue(full.data.payload?.headers ?? undefined, "Cc"),
            ].join("\n"),
            threadIds: full.data.threadId ? [full.data.threadId] : [],
            from: senderAddress(
              extractHeaderValue(full.data.payload?.headers ?? undefined, "From"),
            ),
            labelIds: full.data.labelIds ?? [],
          };
        } catch (err) {
          return { id: m.id, error: err instanceof Error ? err.message : "unknown" };
        }
      }),
    );
    for (const r of batchResults) if (r) fetched.push(r);
  }
  return { gmail, fetched };
}

// Exchange/Office 365 NDRs come from "MicrosoftExchange<hex>@tenant".
const DSN_SENDER_RX = /^(mailer-daemon|postmaster|mailerdaemon|mdaemon|microsoftexchange[0-9a-f]+)@/i;

function senderAddress(header: string): string {
  return (header.match(/<([^>]+)>/)?.[1] ?? header).trim().toLowerCase();
}

/** A recipient in these threads / at these addresses was already marked bounced. */
async function alreadyBounced(
  admin: SupabaseClient,
  userId: string,
  threadIds: string[],
  emails: string[],
): Promise<boolean> {
  const ors = [
    threadIds.length ? `gmail_thread_id.in.(${threadIds.map((t) => `"${t}"`).join(",")})` : "",
    emails.length ? `contact_email.in.(${emails.map((e) => `"${e}"`).join(",")})` : "",
  ].filter(Boolean);
  if (ors.length === 0) return false;
  const { data } = await admin
    .from("campaign_recipients")
    .select("id")
    .eq("user_id", userId)
    .eq("status", "bounced")
    .or(ors.join(","))
    .limit(1);
  return (data ?? []).length > 0;
}
const DSN_SUBJECT_RX =
  /undeliverable|undelivered|quarantined|address not found|delivery status|delivery incomplete|delivery has failed|failure notice|returned mail|message blocked|mail delivery failed|not delivered|couldn't be delivered|could not be delivered|tidak terkirim/i;

/**
 * IMAP variant of the Gmail BOUNCE_FILTER. The DSN quotes the original
 * headers, so every <Message-ID> we stamped (@sender-domain) that appears in
 * its source is a candidate thread key — the first-touch id is the thread
 * key, and follow-ups carry it in References.
 */
async function fetchImapBounces(
  email: string,
  cfg: SmtpConfig,
  windowDays: number,
): Promise<FetchedBounce[]> {
  const inbox = await fetchRecentInbox(email, cfg, windowDays);
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  const idRx = /<[^<>\s]+@([^<>\s]+)>/g;
  return inbox
    .filter((m) => DSN_SENDER_RX.test(m.from) || DSN_SUBJECT_RX.test(m.subject))
    .slice(-MAX_BOUNCES_PER_RUN)
    .map((m) => ({
      id: `imap:${m.uid}`,
      subject: m.subject,
      body: `${m.text}\n${m.raw}`,
      threadIds: Array.from(
        new Set(
          Array.from(m.raw.matchAll(idRx))
            .filter((x) => x[1].toLowerCase() === domain)
            .map((x) => x[0]),
        ),
      ),
    }));
}
