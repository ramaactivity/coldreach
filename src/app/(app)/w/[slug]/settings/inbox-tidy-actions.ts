"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getWorkspaceBySlug } from "@/lib/workspaces";
import {
  TIDY_ACCOUNT_COLUMNS,
  cleanBacklogRound,
  countBacklog,
  undoLastBacklogRun,
  type BacklogCounts,
  type CleanRound,
  type TidyAccount,
} from "@/lib/inbox-cleanup";

type Fail = { ok: false; error: string };

// Leave headroom under the page's maxDuration (60 s) for the final log write.
const ROUND_BUDGET_MS = 40_000;

/** This workspace's Gmail mailbox, only if it belongs to the signed-in user. */
async function ownedGmail(slug: string): Promise<TidyAccount> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  const workspace = await getWorkspaceBySlug(slug);
  if (!workspace) throw new Error("Workspace tidak ditemukan");
  const { data, error } = await createAdminClient()
    .from("email_accounts")
    .select(TIDY_ACCOUNT_COLUMNS)
    .eq("workspace_id", workspace.id)
    .eq("user_id", user.id)
    .eq("is_active", true)
    .neq("provider", "smtp")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Belum ada akun Gmail aktif di workspace ini");
  return data as TidyAccount;
}

function fail(err: unknown): Fail {
  const msg = err instanceof Error ? err.message : "Gagal";
  return {
    ok: false,
    error: msg.includes("invalid_grant")
      ? "Koneksi Gmail putus. Hubungkan ulang akun ini dulu."
      : msg,
  };
}

export async function checkInboxBacklog(
  slug: string,
): Promise<({ ok: true } & BacklogCounts) | Fail> {
  try {
    return { ok: true, ...(await countBacklog(createAdminClient(), await ownedGmail(slug))) };
  } catch (err) {
    return fail(err);
  }
}

export async function cleanInboxBacklog(
  slug: string,
  runId: string,
): Promise<({ ok: true } & CleanRound) | Fail> {
  try {
    const account = await ownedGmail(slug);
    const round = await cleanBacklogRound(createAdminClient(), account, runId, Date.now() + ROUND_BUDGET_MS);
    if (round.done) revalidatePath(`/w/${slug}/settings`);
    return { ok: true, ...round };
  } catch (err) {
    return fail(err);
  }
}

export async function undoInboxBacklog(
  slug: string,
): Promise<{ ok: true; restored: number } | Fail> {
  try {
    const restored = await undoLastBacklogRun(createAdminClient(), await ownedGmail(slug));
    revalidatePath(`/w/${slug}/settings`);
    return { ok: true, restored };
  } catch (err) {
    return fail(err);
  }
}

export async function setInboxTidy(
  slug: string,
  enabled: boolean,
): Promise<{ ok: true } | Fail> {
  try {
    const account = await ownedGmail(slug);
    const { error } = await (await createClient())
      .from("email_accounts")
      .update({ inbox_tidy: enabled })
      .eq("id", account.id)
      .eq("user_id", account.user_id);
    if (error) throw new Error(error.message);
    revalidatePath(`/w/${slug}/settings`);
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
}
