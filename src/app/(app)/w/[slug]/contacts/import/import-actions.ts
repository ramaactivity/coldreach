"use server";

import { z } from "zod";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getWorkspaceBySlug } from "@/lib/workspaces";
import type {
  AnalysisRow,
  AnalysisResult,
  ChunkResult,
  ImportRowWithIndex,
  SkippedDetail,
} from "./import-shared";

const EmailSchema = z.string().email();

// Optional profile fields. On a new contact they're inserted; on an existing
// one (same primary email) they only fill what's still empty — re-importing
// an Apollo export enriches old contacts without overwriting anything.
const FILLABLE = [
  "phone",
  "company_phone",
  "linkedin_url",
  "instagram_url",
  "facebook_url",
  "twitter_url",
  "city",
  "website",
  "position",
  "company",
  "apollo_id",
] as const;

function fillable(row: ImportRowWithIndex): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of FILLABLE) {
    const v = row[k]?.trim();
    if (v) out[k] = v;
  }
  return out;
}

// Apollo "Email Status" (Verified / Unverified / Extrapolated / …).
function apolloStatusFields(row: ImportRowWithIndex): Record<string, unknown> {
  const st = row.email_status?.trim().toLowerCase();
  if (!st) return {};
  const now = new Date().toISOString();
  return {
    email_status: st,
    enriched_at: now,
    email_verified_at: st === "verified" ? now : null,
  };
}

type EmailIndex = {
  primaries: Map<string, string>;
  altsToContact: Map<string, string>;
};

type Supabase = Awaited<ReturnType<typeof createClient>>;

// Look up only the emails present in this CSV/chunk. Loading every contact
// and indexing it in JS silently stopped at PostgREST's 1,000-row cap, so
// with 27k+ contacts most existing ones were reported as "new".
async function loadExistingEmailIndex(
  supabase: Supabase,
  userId: string,
  rows: Array<{ email?: string; alt_emails?: string[] }>,
): Promise<EmailIndex> {
  const emails = Array.from(
    new Set(
      rows
        .flatMap((r) => [r.email ?? "", ...(r.alt_emails ?? [])])
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
  );
  const primaries = new Map<string, string>();
  const altsToContact = new Map<string, string>();
  const BATCH = 200;
  for (let i = 0; i < emails.length; i += BATCH) {
    const batch = emails.slice(i, i + BATCH);
    const [prim, alts] = await Promise.all([
      supabase
        .from("contacts")
        .select("id, email")
        .eq("user_id", userId)
        .is("deleted_at", null)
        .in("email", batch),
      supabase
        .from("contacts")
        .select("id, alt_emails")
        .eq("user_id", userId)
        .is("deleted_at", null)
        .overlaps("alt_emails", batch),
    ]);
    if (prim.error) throw new Error(prim.error.message);
    if (alts.error) throw new Error(alts.error.message);
    for (const r of (prim.data ?? []) as Array<{ id: string; email: string }>) {
      primaries.set(r.email.toLowerCase(), r.id);
    }
    for (const r of (alts.data ?? []) as Array<{
      id: string;
      alt_emails: string[] | null;
    }>) {
      for (const a of r.alt_emails ?? []) altsToContact.set(a.toLowerCase(), r.id);
    }
  }
  return { primaries, altsToContact };
}

/**
 * Pre-import dry-run: classify each row without writing anything.
 */
export async function analyzeImport(
  slug: string,
  rows: AnalysisRow[],
): Promise<AnalysisResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const ws = await getWorkspaceBySlug(slug);
  if (!ws) {
    return {
      totalRows: rows.length,
      willImport: 0,
      skipped: [],
    };
  }

  const { primaries, altsToContact } = await loadExistingEmailIndex(
    supabase,
    user.id,
    rows,
  );

  const seenInCsv = new Set<string>();
  const skipped: SkippedDetail[] = [];
  let willImport = 0;

  for (const r of rows) {
    const raw = r.email?.trim().toLowerCase() ?? "";
    if (!raw) {
      skipped.push({ rowIndex: r.rowIndex, email: "", reason: "missing_email" });
      continue;
    }
    if (!EmailSchema.safeParse(raw).success) {
      skipped.push({ rowIndex: r.rowIndex, email: raw, reason: "invalid_email" });
      continue;
    }
    if (seenInCsv.has(raw)) {
      skipped.push({ rowIndex: r.rowIndex, email: raw, reason: "duplicate_in_csv" });
      continue;
    }
    seenInCsv.add(raw);
    if (primaries.has(raw)) {
      skipped.push({ rowIndex: r.rowIndex, email: raw, reason: "duplicate_primary" });
      continue;
    }
    if (altsToContact.has(raw)) {
      skipped.push({ rowIndex: r.rowIndex, email: raw, reason: "duplicate_alt" });
      continue;
    }
    willImport++;
  }

  return { totalRows: rows.length, willImport, skipped };
}

/**
 * Insert one chunk of contacts. Each chunk re-fetches the email index
 * so previous chunks (within the same import session) are seen as
 * "already imported" rather than retried.
 */
export async function importContactsChunk(
  slug: string,
  rows: ImportRowWithIndex[],
  defaultTags: string[],
): Promise<ChunkResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const workspace = await getWorkspaceBySlug(slug);
  if (!workspace) {
    return {
      imported: 0,
      updated: 0,
      skipped: [],
      failed: rows.length,
      errors: ["Workspace not found"],
    };
  }

  const { primaries, altsToContact } = await loadExistingEmailIndex(
    supabase,
    user.id,
    rows,
  );

  const skipped: SkippedDetail[] = [];
  const seenInChunk = new Set<string>();
  type ToInsert = { rowIndex: number; record: Record<string, unknown> };
  const toInsert: ToInsert[] = [];
  const toFill: Array<{ contactId: string; fields: Record<string, string> }> = [];

  for (const row of rows) {
    const raw = row.email?.trim().toLowerCase() ?? "";
    if (!raw) {
      skipped.push({ rowIndex: row.rowIndex, email: "", reason: "missing_email" });
      continue;
    }
    if (!EmailSchema.safeParse(raw).success) {
      skipped.push({ rowIndex: row.rowIndex, email: raw, reason: "invalid_email" });
      continue;
    }
    if (seenInChunk.has(raw)) {
      skipped.push({ rowIndex: row.rowIndex, email: raw, reason: "duplicate_in_csv" });
      continue;
    }
    seenInChunk.add(raw);
    if (primaries.has(raw)) {
      skipped.push({ rowIndex: row.rowIndex, email: raw, reason: "duplicate_primary" });
      const fields = fillable(row);
      if (Object.keys(fields).length > 0) {
        toFill.push({ contactId: primaries.get(raw)!, fields });
      }
      continue;
    }
    if (altsToContact.has(raw)) {
      skipped.push({ rowIndex: row.rowIndex, email: raw, reason: "duplicate_alt" });
      continue;
    }

    const tags = [
      ...defaultTags,
      ...(row.tags
        ? row.tags
            .split(/[,;]/)
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean)
        : []),
    ];

    const altEmails = Array.from(
      new Set(
        (row.alt_emails ?? [])
          .map((e) => e.trim().toLowerCase())
          .filter(
            (e) =>
              e &&
              e !== raw &&
              EmailSchema.safeParse(e).success &&
              !primaries.has(e) &&
              !altsToContact.has(e),
          ),
      ),
    );

    toInsert.push({
      rowIndex: row.rowIndex,
      record: {
        user_id: user.id,
        email: raw,
        alt_emails: altEmails,
        first_name: row.first_name?.trim() || null,
        last_name: row.last_name?.trim() || null,
        company: row.company?.trim() || null,
        position: row.position?.trim() || null,
        phone: row.phone?.trim() || null,
        website: row.website?.trim() || null,
        notes: row.notes?.trim() || null,
        ...fillable(row),
        ...apolloStatusFields(row),
        tags: Array.from(new Set(tags)),
        source: "csv_import",
      },
    });
  }

  const updated = await fillExisting(supabase, user.id, toFill);

  if (toInsert.length === 0) {
    return { imported: 0, updated, skipped, failed: 0, errors: [] };
  }

  let imported = 0;
  let failed = 0;
  const errors: string[] = [];

  const { data, error } = await supabase
    .from("contacts")
    .upsert(
      toInsert.map((t) => t.record),
      { onConflict: "user_id,email", ignoreDuplicates: true },
    )
    .select("id");

  if (error) {
    failed = toInsert.length;
    errors.push(error.message);
  } else {
    imported = data?.length ?? 0;
    if (imported < toInsert.length) {
      const diff = toInsert.length - imported;
      for (let k = 0; k < diff; k++) {
        skipped.push({
          rowIndex: toInsert[toInsert.length - 1 - k].rowIndex,
          email: String(toInsert[toInsert.length - 1 - k].record.email),
          reason: "duplicate_primary",
        });
      }
    }
    if (data && data.length > 0) {
      const wsData = data.map((c: { id: string }) => ({
        contact_id: c.id,
        workspace_id: workspace.id,
        user_id: user.id,
        lead_stage_id: "new",
        lead_stage_updated_at: new Date().toISOString(),
      }));
      await supabase
        .from("contact_workspace_data")
        .upsert(wsData, {
          onConflict: "contact_id,workspace_id",
          ignoreDuplicates: true,
        });
    }
  }

  revalidatePath(`/w/${slug}/contacts`);

  return { imported, updated, skipped, failed, errors };
}

/** Fill only the empty columns of existing contacts. Returns rows changed. */
async function fillExisting(
  supabase: Supabase,
  userId: string,
  items: Array<{ contactId: string; fields: Record<string, string> }>,
): Promise<number> {
  if (items.length === 0) return 0;
  const { data } = await supabase
    .from("contacts")
    .select(["id", ...FILLABLE].join(", "))
    .eq("user_id", userId)
    .in(
      "id",
      items.map((i) => i.contactId),
    );
  const current = new Map(
    ((data ?? []) as unknown as Array<Record<string, string | null>>).map((r) => [
      r.id as string,
      r,
    ]),
  );
  let changed = 0;
  await Promise.all(
    items.map(async ({ contactId, fields }) => {
      const cur = current.get(contactId);
      if (!cur) return;
      const patch: Record<string, string> = {};
      for (const [k, v] of Object.entries(fields)) {
        if (!cur[k]?.trim()) patch[k] = v;
      }
      if (Object.keys(patch).length === 0) return;
      const { error } = await supabase
        .from("contacts")
        .update(patch)
        .eq("id", contactId)
        .eq("user_id", userId);
      if (!error) changed++;
    }),
  );
  return changed;
}
