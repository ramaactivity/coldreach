import { NextResponse, type NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getApolloCreditStatus } from "@/lib/apollo-credits";
import { gatherNewApolloIds, importApolloIds } from "@/lib/apollo-import";
import {
  personaTag,
  personaToCriteria,
  type ApolloPersona,
} from "@/lib/apollo-persona";

export const maxDuration = 60;

const RUN_BUDGET_MS = 45_000; // leave headroom under Vercel's 60s kill
// Final stretch before the Apollo cycle resets: ignore the pacing AND the
// estimate, and keep revealing until Apollo itself stops returning emails.
// The estimate can't see credits spent in the Apollo UI, and unused credits
// are lost at reset, so the last 48h always burns whatever is really left.
const BURN_WINDOW_MS = 48 * 3600 * 1000;
const BATCH = 50; // reveal in small rounds so a deadline never strands a batch
const WIB_OFFSET_MS = 7 * 3600 * 1000;
// Above the old pool (0–100), below replied contacts (500/1000) — see 0048.
const FRESH_LEAD_PRIORITY = 300;

type AutoConfig = { enabled?: boolean; workspace_id?: string };

/**
 * Hourly cron — spends the monthly Apollo credits on new leads automatically
 * so they don't expire unused. Opt-in per user via
 * users.preferences.apollo_auto = { enabled: true, workspace_id }.
 * Rotates through every saved persona (users.preferences.apollo_personas),
 * only candidates Apollo has an email for, reveals them, imports into
 * contacts tagged per persona. Leads Apollo marks "verified" go straight into
 * the send queues of the persona's queueWorkspaces (deliverable-audience
 * queues would otherwise never pick a never-emailed contact).
 *
 * Pacing: remaining estimate ÷ hourly runs left until reset, so credits are
 * spread across the month; inside the final 48h it burns everything.
 *
 * pg_cron: 7 * * * * (every hour, 24/7). Auth: X-Cron-Secret.
 *   curl -H "X-Cron-Secret: $CRON_SECRET" http://localhost:3000/api/cron/apollo-autosource
 */
export async function GET(request: NextRequest) {
  const cronSecret = request.headers.get("x-cron-secret");
  if (!process.env.CRON_SECRET || cronSecret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const deadlineMs = Date.now() + RUN_BUDGET_MS;
  const admin = createAdminClient();

  const { data: users, error } = await admin
    .from("users")
    .select("id, preferences")
    .eq("preferences->apollo_auto->>enabled", "true");
  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  const results = [];
  for (const u of users ?? []) {
    const prefs = (u as { preferences?: Record<string, unknown> }).preferences ?? {};
    const cfg = (prefs.apollo_auto ?? {}) as AutoConfig;
    const personas = Array.isArray(prefs.apollo_personas)
      ? (prefs.apollo_personas as ApolloPersona[])
      : [];
    const userId = (u as { id: string }).id;
    if (!cfg.workspace_id || personas.length === 0) {
      results.push({ userId, skipped: "missing workspace_id or personas" });
      continue;
    }

    // Active, non-manual send queues per workspace slug, for enqueueing.
    const { data: qrows } = await admin
      .from("send_queues")
      .select("id, audience_filter, workspaces!inner(slug)")
      .eq("user_id", userId)
      .eq("is_active", true)
      .is("paused_at", null);
    const queuesBySlug = new Map<string, string[]>();
    for (const q of (qrows ?? []) as unknown as Array<{
      id: string;
      audience_filter: { type?: string } | null;
      workspaces: { slug: string };
    }>) {
      if (q.audience_filter?.type === "manual") continue;
      const list = queuesBySlug.get(q.workspaces.slug) ?? [];
      list.push(q.id);
      queuesBySlug.set(q.workspaces.slug, list);
    }

    const credit = await getApolloCreditStatus(userId);
    const nextResetMs = Date.parse(`${credit.nextResetIso}T00:00:00Z`) - WIB_OFFSET_MS;
    const msLeft = nextResetMs - Date.now();
    const burn = msLeft <= BURN_WINDOW_MS;
    const runsLeft = Math.max(1, Math.ceil(msLeft / 3600_000));
    const budget = burn ? Infinity : Math.ceil(credit.remainingEst / runsLeft);

    let spent = 0;
    let imported = 0;
    let enqueued = 0;
    let stopReason = "budget reached";
    const exhausted = new Set<string>();
    const perPersona: Record<string, number> = {};
    // Round-robin, starting at a different persona each hour so small hourly
    // budgets still spread across all personas over the day.
    let turn = new Date().getUTCHours();
    try {
      while (spent < budget) {
        if (Date.now() > deadlineMs) {
          stopReason = "time budget";
          break;
        }
        const live = personas.filter((p) => !exhausted.has(p.id));
        if (live.length === 0) {
          stopReason = "all personas exhausted";
          break;
        }
        const persona = live[turn++ % live.length];
        const want = Math.min(BATCH, budget - spent);
        const ids = await gatherNewApolloIds(
          admin,
          userId,
          personaToCriteria(persona),
          want,
          { onlyWithEmail: true, deadlineMs },
        );
        if (ids.length === 0) {
          exhausted.add(persona.id);
          continue;
        }
        const res = await importApolloIds(admin, userId, cfg.workspace_id, ids, {
          tags: [personaTag(persona)],
          logMeta: { source: "auto", persona: persona.name },
        });
        spent += res.credits_used ?? 0;
        imported += res.imported ?? 0;
        perPersona[persona.name] = (perPersona[persona.name] ?? 0) + (res.imported ?? 0);
        const verified = res.verified_ids ?? [];
        if (verified.length > 0) {
          for (const slug of persona.queueWorkspaces ?? []) {
            for (const queueId of queuesBySlug.get(slug) ?? []) {
              const { data: n, error: qErr } = await admin.rpc("enqueue_contacts", {
                p_queue_id: queueId,
                p_contact_ids: verified,
                p_priority: FRESH_LEAD_PRIORITY,
              });
              if (qErr) console.error("enqueue_contacts failed:", qErr.message);
              else enqueued += (n as number) ?? 0;
            }
          }
        }
        // Candidates all flagged has_email, yet nothing revealed → Apollo is
        // out of credits (or refusing). Stop; next run tries again.
        if ((res.credits_used ?? 0) === 0 && (res.no_email ?? 0) > 0) {
          stopReason = "Apollo revealed nothing (credits likely used up)";
          break;
        }
      }
    } catch (e) {
      stopReason = e instanceof Error ? e.message : "Apollo error";
    }

    results.push({
      userId,
      burn,
      remaining_est_before: credit.remainingEst,
      budget: burn ? "all" : budget,
      credits_used: spent,
      imported,
      enqueued,
      per_persona: perPersona,
      stop: stopReason,
    });
  }

  console.log("apollo-autosource", JSON.stringify(results));
  return NextResponse.json({ ok: true, triggered_at: new Date().toISOString(), results });
}
