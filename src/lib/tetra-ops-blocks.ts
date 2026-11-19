import type { SupabaseClient } from "@supabase/supabase-js";

type Admin = SupabaseClient;

type Blocked = {
  id: string;
  email: string | null;
  status: string;
  alasan_berhenti: string | null;
};

export type BlockSync =
  | { ok: true; blocked: number; matched: number; excluded: number; cancelled: number; contacts_blocked: number }
  // held_workspace_ids: workspaces whose queues must NOT send this tick.
  // null = the hold list itself couldn't be read → hold every queue.
  | { ok: false; error: string; held_workspace_ids: string[] | null };

// jangan_hubungi (STOP) wins over tolak, tolak over berhenti.
const SEVERITY: Record<string, number> = { berhenti: 1, tolak: 2, jangan_hubungi: 3 };
const UUID_PREFIX = /^[0-9a-f-]{36}/;

/**
 * Pull the prospects Tetra Ops says must not be contacted (berhenti / tolak /
 * jangan_hubungi) and apply them before a send tick (Rama, 2026-11-19):
 *   - every photography ("Tetra") workspace: contact_workspace_data.is_excluded
 *     and unsent queue rows → skipped. Tiska keeps the contact.
 *   - jangan_hubungi additionally sets contacts.status='blocked' (all
 *     workspaces, like an email unsubscribe).
 * Matching: queue_recipients.external_ref = prospek id (Hermes may append a
 * suffix, e.g. "<id>-pic"), plus the prospect's email.
 *
 * Pulled at send time because Tetra Ops changes status from several places
 * (WA bot writes straight to its DB, bot endpoint, MCP) — no single hook.
 * Failure is fail-closed for workspaces that send Tetra Ops drafts
 * (approval_mode set, i.e. Hermes Sales): they hold until the next tick.
 * Reopening a prospect in Tetra Ops does NOT lift the exclusion here.
 */
export async function syncTetraOpsBlocks(admin: Admin): Promise<BlockSync> {
  let list: Blocked[];
  try {
    const url = process.env.TETRA_OPS_URL;
    const token = process.env.TETRA_OPS_TOKEN;
    if (!url || !token) throw new Error("TETRA_OPS_URL / TETRA_OPS_TOKEN not set");
    const res = await fetch(`${url}/api/coldreach/prospek-blokir`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Tetra Ops HTTP ${res.status}`);
    const body = (await res.json()) as { prospek?: unknown };
    if (!Array.isArray(body.prospek)) throw new Error("Tetra Ops: no prospek array");
    list = body.prospek as Blocked[];
  } catch (e) {
    return hold(admin, e instanceof Error ? e.message : String(e));
  }
  try {
    return { ok: true, blocked: list.length, ...(await apply(admin, list)) };
  } catch (e) {
    return hold(admin, e instanceof Error ? e.message : String(e));
  }
}

async function hold(admin: Admin, error: string): Promise<BlockSync> {
  console.error(`[tetra-ops-blocks] ${error} — holding Tetra Ops draft queues`);
  const { data, error: wsErr } = await admin
    .from("workspaces")
    .select("id")
    .not("approval_mode", "is", null);
  return { ok: false, error, held_workspace_ids: wsErr ? null : (data ?? []).map((w) => w.id as string) };
}

async function apply(admin: Admin, list: Blocked[]) {
  const empty = { matched: 0, excluded: 0, cancelled: 0, contacts_blocked: 0 };
  if (list.length === 0) return empty;
  const byId = new Map(list.map((p) => [p.id, p]));
  const emails = Array.from(
    new Set(list.flatMap((p) => (p.email ? [p.email.trim(), p.email.trim().toLowerCase()] : []))),
  );

  // ponytail: whole external_ref set + one IN list of emails per tick; filter
  // server-side by id/email if Hermes drafts reach the tens of thousands.
  const refs: Array<{ contact_id: string; external_ref: string }> = [];
  // PostgREST caps a response at 1000 rows — page through.
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin
      .from("queue_recipients")
      .select("contact_id, external_ref")
      .not("external_ref", "is", null)
      .order("id")
      .range(from, from + 999);
    if (error) throw new Error(`external_ref read: ${error.message}`);
    refs.push(...((data ?? []) as typeof refs));
    if (!data || data.length < 1000) break;
  }
  const emailRes = emails.length
    ? await admin.from("contacts").select("id, email").in("email", emails)
    : { data: [], error: null };
  if (emailRes.error) throw new Error(`contacts read: ${emailRes.error.message}`);

  // contact_id → most severe status (+ reason for the log/exclusion note).
  const hit = new Map<string, Blocked>();
  const mark = (contactId: string, p: Blocked | undefined) => {
    if (!p) return;
    const prev = hit.get(contactId);
    if (!prev || (SEVERITY[p.status] ?? 0) > (SEVERITY[prev.status] ?? 0)) hit.set(contactId, p);
  };
  for (const r of refs) {
    const id = r.external_ref.match(UUID_PREFIX)?.[0];
    if (id) mark(r.contact_id, byId.get(id));
  }
  const byEmail = new Map(list.filter((p) => p.email).map((p) => [p.email!.trim().toLowerCase(), p]));
  for (const c of emailRes.data ?? []) mark(c.id as string, byEmail.get((c.email as string).toLowerCase()));
  if (hit.size === 0) return empty;

  const contactIds = Array.from(hit.keys());
  const [contactsRes, wsRes, doneRes] = await Promise.all([
    admin.from("contacts").select("id, user_id, status").in("id", contactIds),
    admin.from("workspaces").select("id, user_id").eq("business_type", "photography"),
    admin
      .from("contact_workspace_data")
      .select("contact_id, workspace_id")
      .in("contact_id", contactIds)
      .eq("is_excluded", true),
  ]);
  for (const r of [contactsRes, wsRes, doneRes]) if (r.error) throw new Error(r.error.message);
  const done = new Set((doneRes.data ?? []).map((r) => `${r.contact_id}:${r.workspace_id}`));
  const tetraWs = (wsRes.data ?? []) as Array<{ id: string; user_id: string }>;

  const rows = [];
  const toBlock: string[] = [];
  for (const c of (contactsRes.data ?? []) as Array<{ id: string; user_id: string; status: string }>) {
    const p = hit.get(c.id)!;
    const reason = `Tetra Ops: ${p.status}${p.alasan_berhenti ? ` (${p.alasan_berhenti})` : ""}`;
    for (const w of tetraWs) {
      if (w.user_id !== c.user_id || done.has(`${c.id}:${w.id}`)) continue;
      rows.push({ contact_id: c.id, workspace_id: w.id, user_id: c.user_id, is_excluded: true, excluded_reason: reason });
    }
    if (p.status === "jangan_hubungi" && c.status === "active") toBlock.push(c.id);
  }

  const [upRes, cancelRes, blockRes] = await Promise.all([
    rows.length
      ? admin.from("contact_workspace_data").upsert(rows, { onConflict: "contact_id,workspace_id" })
      : Promise.resolve({ error: null }),
    tetraWs.length
      ? admin
          .from("queue_recipients")
          .update({ status: "skipped", status_reason: "Tetra Ops: prospek diblokir" })
          .in("contact_id", contactIds)
          .in("workspace_id", tetraWs.map((w) => w.id))
          .in("status", ["pending", "awaiting_approval"])
          .select("id")
      : Promise.resolve({ data: [], error: null }),
    toBlock.length
      ? admin.from("contacts").update({ status: "blocked" }).in("id", toBlock).select("id")
      : Promise.resolve({ data: [], error: null }),
  ]);
  for (const r of [upRes, cancelRes, blockRes]) if (r.error) throw new Error(r.error.message);

  const out = {
    matched: hit.size,
    excluded: rows.length,
    cancelled: cancelRes.data?.length ?? 0,
    contacts_blocked: blockRes.data?.length ?? 0,
  };
  if (out.excluded || out.cancelled || out.contacts_blocked) {
    const userId = (contactsRes.data?.[0] as { user_id: string } | undefined)?.user_id;
    if (userId) {
      await admin.from("activity_log").insert({
        user_id: userId,
        activity_type: "tetra_ops_block_sync",
        entity_type: "contact",
        metadata: { ...out, contacts: contactIds.map((id) => ({ id, status: hit.get(id)!.status })) },
      });
    }
  }
  return out;
}

/**
 * Contacts excluded from one workspace (contact_workspace_data.is_excluded —
 * set by syncTetraOpsBlocks). Every send path checks this; throws on a read
 * error so callers don't send blind.
 */
export async function excludedContactIds(admin: Admin, workspaceId: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin
      .from("contact_workspace_data")
      .select("contact_id")
      .eq("workspace_id", workspaceId)
      .eq("is_excluded", true)
      .order("contact_id")
      .range(from, from + 999);
    if (error) throw new Error(`excluded contacts read: ${error.message}`);
    for (const r of data ?? []) ids.add(r.contact_id as string);
    if (!data || data.length < 1000) break;
  }
  return ids;
}
