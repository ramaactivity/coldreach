import { createAdminClient } from "@/lib/supabase/admin";
import { foldAutoSourceDays, type AutoSourceDay, type CreditLogRow } from "@/lib/apollo-history";

export type { AutoSourceDay };

// Apollo credit estimate. Apollo's live balance isn't exposed via API, so we
// estimate: start from the monthly limit (or a manual sync baseline) and
// subtract credits spent via ColdReach (logged to activity_log on every
// reveal). The number is clearly labelled an estimate in the UI.

const WIB_OFFSET_MS = 7 * 3600 * 1000;

export type ApolloCreditStatus = {
  limit: number;
  usedThisCycle: number;
  remainingEst: number;
  resetDay: number;
  cycleStartIso: string;
  nextResetIso: string; // YYYY-MM-DD (WIB)
  daysToReset: number;
  /** Still a meaningful chunk unused AND reset is near → nudge to use it. */
  unusedHint: boolean;
  isEstimate: boolean;
};

function clampDay(d: number): number {
  if (!Number.isFinite(d)) return 1;
  return Math.min(28, Math.max(1, Math.floor(d)));
}

// UTC instant for 00:00 WIB on the given WIB calendar day.
function wibMidnightUtc(y: number, m0: number, day: number): number {
  return Date.UTC(y, m0, day) - WIB_OFFSET_MS;
}

/** userId must already be authenticated by the caller (page session or cron). */
export async function getApolloCreditStatus(userId: string): Promise<ApolloCreditStatus> {
  // Admin read: a user-scoped read that came back empty (session hiccup)
  // silently fell back to the defaults (2,560 / reset day 1) and showed ≈0
  // left while Apollo still had 2,214. An unreadable row is an error, not 0.
  const admin = createAdminClient();
  const { data: u, error: uErr } = await admin
    .from("users")
    .select(
      "apollo_credit_limit, apollo_cycle_reset_day, apollo_credits_synced_remaining, apollo_credits_synced_at",
    )
    .eq("id", userId)
    .single();
  if (uErr) throw new Error(`apollo credit settings: ${uErr.message}`);

  const limit = (u as { apollo_credit_limit?: number } | null)
    ?.apollo_credit_limit ?? 2560;
  const resetDay = clampDay(
    (u as { apollo_cycle_reset_day?: number } | null)?.apollo_cycle_reset_day ??
      1,
  );
  const syncedRemaining = (
    u as { apollo_credits_synced_remaining?: number | null } | null
  )?.apollo_credits_synced_remaining;
  const syncedAt = (u as { apollo_credits_synced_at?: string | null } | null)
    ?.apollo_credits_synced_at;

  // WIB "now" for cycle math.
  const wibNow = new Date(Date.now() + WIB_OFFSET_MS);
  const y = wibNow.getUTCFullYear();
  const m0 = wibNow.getUTCMonth();
  const d = wibNow.getUTCDate();

  // Cycle start = most recent resetDay (this month if we're past it, else
  // previous month).
  const cycleStartMs =
    d >= resetDay
      ? wibMidnightUtc(y, m0, resetDay)
      : wibMidnightUtc(y, m0 - 1, resetDay);
  // Next reset = following month's resetDay.
  const nextResetMs =
    d >= resetDay
      ? wibMidnightUtc(y, m0 + 1, resetDay)
      : wibMidnightUtc(y, m0, resetDay);

  // Baseline: prefer a manual sync done within this cycle.
  let baseRemaining = limit;
  let spendSinceMs = cycleStartMs;
  if (
    typeof syncedRemaining === "number" &&
    syncedAt &&
    new Date(syncedAt).getTime() >= cycleStartMs
  ) {
    baseRemaining = syncedRemaining;
    spendSinceMs = new Date(syncedAt).getTime();
  }

  // Sum credits spent via ColdReach since the baseline point. activity_log is
  // service-role-only under RLS, so read it with the admin client (a
  // user-scoped read returns nothing).
  let spent = 0;
  {
    const { data: rows, error } = await admin
      .from("activity_log")
      .select("metadata, created_at")
      .eq("user_id", userId)
      .eq("activity_type", "apollo_credits_used")
      // Strictly-after the sync baseline: a reveal logged in the same second
      // as the manual sync is already reflected in that synced figure, so
      // counting it again would drift the estimate pessimistic.
      .gt("created_at", new Date(spendSinceMs).toISOString());
    if (error) throw new Error(`apollo credit log: ${error.message}`);
    for (const r of rows ?? []) {
      const c = (r as { metadata?: { count?: unknown } | null }).metadata
        ?.count;
      const n = typeof c === "number" ? c : Number(c);
      if (Number.isFinite(n) && n > 0) spent += n;
    }
  }

  const remainingEst = Math.max(0, baseRemaining - spent);
  const usedThisCycle = Math.max(0, limit - remainingEst);
  const daysToReset = Math.max(
    0,
    Math.ceil((nextResetMs - Date.now()) / (24 * 3600 * 1000)),
  );

  return {
    limit,
    usedThisCycle,
    remainingEst,
    resetDay,
    cycleStartIso: new Date(cycleStartMs).toISOString(),
    nextResetIso: new Date(nextResetMs + WIB_OFFSET_MS)
      .toISOString()
      .slice(0, 10),
    daysToReset,
    unusedHint: remainingEst > limit * 0.25 && daysToReset <= 7,
    isEstimate: true,
  };
}

/** Daily history of the auto-source cron for the Cari Lead page. */
export async function getAutoSourceHistory(userId: string, days = 14): Promise<AutoSourceDay[]> {
  const { data, error } = await createAdminClient()
    .from("activity_log")
    .select("created_at, metadata")
    .eq("user_id", userId)
    .eq("activity_type", "apollo_credits_used")
    .gte("created_at", new Date(Date.now() - (days + 1) * 864e5).toISOString())
    .limit(5000);
  if (error) throw new Error(`apollo history: ${error.message}`);
  return foldAutoSourceDays((data ?? []) as CreditLogRow[], days);
}
