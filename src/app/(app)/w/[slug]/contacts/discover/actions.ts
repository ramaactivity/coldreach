"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getWorkspaceBySlug } from "@/lib/workspaces";
import {
  apolloSearchPeople,
  apolloCounts,
  type ApolloPerson,
  type ApolloSearchCriteria,
} from "@/lib/apollo";
import {
  importApolloIds,
  gatherNewApolloIds,
  type ImportResult,
} from "@/lib/apollo-import";
import type { ApolloPersona } from "@/lib/apollo-persona";

export type { ImportResult, ApolloPersona };

export type DiscoverPerson = ApolloPerson & { alreadyImported: boolean };

export type SearchState = {
  error?: string;
  people?: DiscoverPerson[];
  page?: number;
  totalPages?: number;
  totalEntries?: number;
  counts?: { total: number; netNew: number; saved: number };
  nextPage?: number | null; // next Apollo page to load, or null when exhausted
};

async function authWorkspace(slug: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  const workspace = await getWorkspaceBySlug(slug);
  return { supabase, user, workspace };
}

/**
 * Free People Search for one page. The client accumulates pages (Load more)
 * so client-side filter/sort span everything loaded, not just one page.
 * `withCounts` only on the first (fresh) call to save 3 extra count calls.
 */
export async function searchApollo(
  slug: string,
  criteria: ApolloSearchCriteria,
  page: number = 1,
  withCounts: boolean = true,
): Promise<SearchState> {
  const { supabase, user, workspace } = await authWorkspace(slug);
  if (!workspace) return { error: "Workspace not found" };

  let res;
  let counts;
  try {
    [res, counts] = await Promise.all([
      apolloSearchPeople({ ...criteria, perPage: 100 }, page),
      withCounts ? apolloCounts(criteria) : Promise.resolve(undefined),
    ]);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Apollo search gagal" };
  }

  const ids = res.people.map((p) => p.id);
  const existing = new Set<string>();
  if (ids.length > 0) {
    const { data } = await supabase
      .from("contacts")
      .select("apollo_id")
      .eq("user_id", user.id)
      .in("apollo_id", ids);
    for (const r of data ?? []) {
      const a = (r as { apollo_id: string | null }).apollo_id;
      if (a) existing.add(a);
    }
  }

  return {
    people: res.people.map((p) => ({
      ...p,
      alreadyImported: existing.has(p.id),
    })),
    page: res.page,
    totalPages: res.totalPages,
    totalEntries: res.totalEntries,
    nextPage: res.page < res.totalPages ? res.page + 1 : null,
    counts,
  };
}

// Thin wrapper: shared import core + page revalidation.
async function doImport(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  workspaceId: string,
  slug: string,
  apolloIds: string[],
): Promise<ImportResult> {
  const res = await importApolloIds(supabase, userId, workspaceId, apolloIds);
  if ((res.imported ?? 0) > 0 || (res.credits_used ?? 0) > 0) {
    revalidatePath(`/w/${slug}/contacts`);
    revalidatePath(`/w/${slug}/dashboard`);
  }
  return res;
}

/** Import selected candidates by Apollo id. */
export async function importApollo(
  slug: string,
  apolloIds: string[],
): Promise<ImportResult> {
  const { supabase, user, workspace } = await authWorkspace(slug);
  if (!workspace) return { error: "Workspace not found" };
  if (!apolloIds.length) return { error: "Pilih minimal 1 kontak" };
  try {
    return await doImport(supabase, user.id, workspace.id, slug, apolloIds);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Import gagal" };
  }
}

/**
 * Quick mode: walk free search pages, collect the first N people that aren't
 * already in ColdReach (by apollo_id), then import. Supports large N (e.g.
 * "use all remaining credits") via multi-page gather.
 */
export async function quickImportApollo(
  slug: string,
  criteria: ApolloSearchCriteria,
  n: number,
): Promise<ImportResult> {
  const { supabase, user, workspace } = await authWorkspace(slug);
  if (!workspace) return { error: "Workspace not found" };
  const want = Math.max(1, Math.floor(n));
  try {
    const collected = await gatherNewApolloIds(supabase, user.id, criteria, want);
    if (collected.length === 0)
      return { found: 0, deduped: 0, imported: 0, credits_used: 0 };
    return await doImport(supabase, user.id, workspace.id, slug, collected);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Quick import gagal" };
  }
}

/** Manual baseline correction for the credit estimate. */
export async function syncApolloCredits(
  slug: string,
  remaining: number,
): Promise<{ error?: string; ok?: boolean }> {
  const { supabase, user, workspace } = await authWorkspace(slug);
  if (!workspace) return { error: "Workspace not found" };
  const val = Math.max(0, Math.floor(remaining));
  const { error } = await supabase
    .from("users")
    .update({
      apollo_credits_synced_remaining: val,
      apollo_credits_synced_at: new Date().toISOString(),
    })
    .eq("id", user.id);
  if (error) return { error: error.message };
  revalidatePath(`/w/${slug}/dashboard`);
  revalidatePath(`/w/${slug}/contacts/discover`);
  return { ok: true };
}

// --- Personas: named search presets, stored in users.preferences.apollo_personas ---

async function readPersonas(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
): Promise<ApolloPersona[]> {
  const { data } = await supabase
    .from("users")
    .select("preferences")
    .eq("id", userId)
    .maybeSingle();
  const prefs = (data as { preferences?: Record<string, unknown> } | null)
    ?.preferences;
  const list = prefs?.apollo_personas;
  return Array.isArray(list) ? (list as ApolloPersona[]) : [];
}

async function writePersonas(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  personas: ApolloPersona[],
): Promise<{ error?: string }> {
  const { data } = await supabase
    .from("users")
    .select("preferences")
    .eq("id", userId)
    .maybeSingle();
  const prefs =
    ((data as { preferences?: Record<string, unknown> } | null)
      ?.preferences as Record<string, unknown>) ?? {};
  const { error } = await supabase
    .from("users")
    .update({ preferences: { ...prefs, apollo_personas: personas } })
    .eq("id", userId);
  return { error: error?.message };
}

export async function saveApolloPersona(
  slug: string,
  persona: Omit<ApolloPersona, "id"> & { id?: string },
): Promise<{ error?: string; personas?: ApolloPersona[] }> {
  const { supabase, user, workspace } = await authWorkspace(slug);
  if (!workspace) return { error: "Workspace not found" };
  if (!persona.name?.trim()) return { error: "Nama persona wajib diisi" };

  const personas = await readPersonas(supabase, user.id);
  const id = persona.id ?? crypto.randomUUID();
  const next: ApolloPersona = {
    id,
    name: persona.name.trim(),
    titles: persona.titles ?? "",
    locations: persona.locations ?? "",
    keywords: persona.keywords ?? "",
    netNewOnly: persona.netNewOnly ?? true,
  };
  const idx = personas.findIndex((p) => p.id === id);
  // Keep fields the UI doesn't edit (employeeRanges, queueWorkspaces).
  if (idx >= 0) personas[idx] = { ...personas[idx], ...next };
  else personas.push(next);

  const res = await writePersonas(supabase, user.id, personas);
  if (res.error) return { error: res.error };
  revalidatePath(`/w/${slug}/contacts/discover`);
  return { personas };
}

export async function deleteApolloPersona(
  slug: string,
  id: string,
): Promise<{ error?: string; personas?: ApolloPersona[] }> {
  const { supabase, user, workspace } = await authWorkspace(slug);
  if (!workspace) return { error: "Workspace not found" };
  const personas = (await readPersonas(supabase, user.id)).filter(
    (p) => p.id !== id,
  );
  const res = await writePersonas(supabase, user.id, personas);
  if (res.error) return { error: res.error };
  revalidatePath(`/w/${slug}/contacts/discover`);
  return { personas };
}
