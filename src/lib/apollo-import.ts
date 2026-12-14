import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  apolloSearchPeople,
  apolloBulkMatch,
  type ApolloSearchCriteria,
} from "@/lib/apollo";

// Credit-safe Apollo import, shared by the Discover UI (user client) and the
// auto-source cron (admin client). Every query is scoped by user_id, so it is
// correct under either client.

export type ImportResult = {
  error?: string;
  found?: number;
  deduped?: number;
  imported?: number;
  credits_used?: number;
  no_email?: number;
  /** Newly inserted contacts whose email Apollo marked "verified". */
  verified_ids?: string[];
};

// Core: dedup by apollo_id → reveal → dedup/backfill by email → insert.
export async function importApolloIds(
  supabase: SupabaseClient,
  userId: string,
  workspaceId: string,
  apolloIds: string[],
  /** logMeta is merged into the apollo_credits_used log row (e.g. source, persona). */
  opts: { tags?: string[]; logMeta?: Record<string, unknown> } = {},
): Promise<ImportResult> {
  const found = apolloIds.length;
  if (found === 0) return { found: 0, deduped: 0, imported: 0, credits_used: 0 };

  // 1. Dedup-first by apollo_id — never spend a reveal credit on a known person.
  const { data: known } = await supabase
    .from("contacts")
    .select("apollo_id")
    .eq("user_id", userId)
    .in("apollo_id", apolloIds);
  const knownIds = new Set(
    (known ?? []).map((r) => (r as { apollo_id: string }).apollo_id),
  );
  const newIds = apolloIds.filter((id) => !knownIds.has(id));
  let deduped = apolloIds.length - newIds.length;
  if (newIds.length === 0) {
    return { found, deduped, imported: 0, credits_used: 0 };
  }

  // 2. Reveal emails (paid).
  const matches = await apolloBulkMatch(newIds);
  const revealed = matches.filter((m) => m.email);
  const noEmail = newIds.length - revealed.length;
  const creditsUsed = revealed.length; // estimate: credit on successful reveal

  if (revealed.length === 0) {
    return { found, deduped, imported: 0, credits_used: 0, no_email: noEmail };
  }

  // 3. Dedup vs existing emails; backfill apollo_id on matches we already have.
  const emails = revealed.map((m) => m.email as string);
  const { data: existingByEmail } = await supabase
    .from("contacts")
    .select("id, email, apollo_id")
    .eq("user_id", userId)
    .in("email", emails);
  const existingEmail = new Map<string, { id: string; apollo_id: string | null }>();
  for (const r of existingByEmail ?? []) {
    const row = r as { id: string; email: string; apollo_id: string | null };
    existingEmail.set(row.email.toLowerCase(), { id: row.id, apollo_id: row.apollo_id });
  }

  const now = new Date().toISOString();
  const statusByEmail = new Map<string, string | null>();
  const toInsert: Array<Record<string, unknown>> = [];
  for (const m of revealed) {
    const email = (m.email as string).toLowerCase();
    const hit = existingEmail.get(email);
    if (hit) {
      deduped++;
      // Backfill apollo_id so future searches dedup this for free.
      if (!hit.apollo_id && m.id) {
        await supabase
          .from("contacts")
          .update({ apollo_id: m.id })
          .eq("id", hit.id);
      }
      continue;
    }
    statusByEmail.set(email, m.email_status);
    const usable = m.email_status === "verified" || m.email_status === "likely";
    toInsert.push({
      user_id: userId,
      email,
      apollo_id: m.id,
      first_name: m.first_name,
      last_name: m.last_name,
      company: m.organization_name,
      position: m.title,
      website: m.organization_website,
      linkedin_url: m.linkedin_url,
      twitter_url: m.twitter_url,
      facebook_url: m.facebook_url,
      company_phone: m.company_phone,
      city: m.city,
      tags: ["apollo", ...(opts.tags ?? [])],
      source: "apollo",
      // Same columns the enrichment flow (0028) fills, so these leads count
      // as checked and the queue can trust the verified ones.
      enriched_at: now,
      email_status: m.email_status,
      email_verified_at: usable ? now : null,
    });
  }

  let imported = 0;
  const verifiedIds: string[] = [];
  if (toInsert.length > 0) {
    const { data: inserted } = await supabase
      .from("contacts")
      .upsert(toInsert, { onConflict: "user_id,email", ignoreDuplicates: true })
      .select("id, email");
    const rows = (inserted ?? []) as Array<{ id: string; email: string }>;
    const ids = rows.map((r) => r.id);
    for (const r of rows) {
      if (statusByEmail.get(r.email.toLowerCase()) === "verified") verifiedIds.push(r.id);
    }
    imported = ids.length;
    if (ids.length > 0) {
      await supabase.from("contact_workspace_data").upsert(
        ids.map((id) => ({
          contact_id: id,
          workspace_id: workspaceId,
          user_id: userId,
          lead_stage_id: "new",
          lead_stage_updated_at: now,
        })),
        { onConflict: "contact_id,workspace_id", ignoreDuplicates: true },
      );
    }
  }

  // Log credit spend for the workspace stat card + reminder. activity_log is
  // service-role-only under RLS, so use the admin client (a user-scoped insert
  // is silently rejected — that's why the estimate didn't move before).
  if (creditsUsed > 0) {
    const admin = createAdminClient();
    const { error: logErr } = await admin.from("activity_log").insert({
      user_id: userId,
      workspace_id: workspaceId,
      activity_type: "apollo_credits_used",
      entity_type: "contacts",
      metadata: { count: creditsUsed, imported, found, ...opts.logMeta },
    });
    if (logErr) console.error("apollo_credits_used log failed:", logErr.message);
  }

  return {
    found,
    deduped,
    imported,
    credits_used: creditsUsed,
    no_email: noEmail,
    verified_ids: verifiedIds,
  };
}

/**
 * Walk free search pages and collect up to `want` people that aren't already
 * in ColdReach (by apollo_id). Search is free; only the later reveal costs.
 */
export async function gatherNewApolloIds(
  supabase: SupabaseClient,
  userId: string,
  criteria: ApolloSearchCriteria,
  want: number,
  opts: { onlyWithEmail?: boolean; deadlineMs?: number; maxPages?: number } = {},
): Promise<string[]> {
  const maxPages = opts.maxPages ?? 40; // safety bound; search is rate-limited
  const collected: string[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= maxPages && collected.length < want; page++) {
    if (opts.deadlineMs && Date.now() > opts.deadlineMs) break;
    const res = await apolloSearchPeople({ ...criteria, perPage: 100 }, page);
    if (res.people.length === 0) break;
    const pageIds = res.people
      .filter((p) => !opts.onlyWithEmail || p.has_email)
      .map((p) => p.id)
      .filter((id) => !seen.has(id));
    pageIds.forEach((id) => seen.add(id));
    if (pageIds.length > 0) {
      const { data: known } = await supabase
        .from("contacts")
        .select("apollo_id")
        .eq("user_id", userId)
        .in("apollo_id", pageIds);
      const knownIds = new Set(
        (known ?? []).map((r) => (r as { apollo_id: string }).apollo_id),
      );
      for (const id of pageIds) {
        if (!knownIds.has(id)) {
          collected.push(id);
          if (collected.length >= want) break;
        }
      }
    }
    if (page >= res.totalPages) break;
  }
  return collected;
}
