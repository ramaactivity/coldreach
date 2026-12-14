import { createClient } from "@/lib/supabase/server";
import type { Workspace } from "@/lib/workspace-constants";

export type Contact = {
  id: string;
  user_id: string;
  email: string;
  alt_emails: string[];
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  position: string | null;
  phone: string | null;
  company_phone: string | null;
  linkedin_url: string | null;
  instagram_url: string | null;
  facebook_url: string | null;
  twitter_url: string | null;
  city: string | null;
  website: string | null;
  notes: string | null;
  custom_fields: Record<string, unknown>;
  tags: string[];
  status: "active" | "unsubscribed" | "blocked" | "bounced";
  source: string | null;
  priority: "low" | "medium" | "high";
  total_emails_sent_all_workspaces: number;
  total_opens_all_workspaces: number;
  total_replies_all_workspaces: number;
  last_contacted_at_any: string | null;
  last_engaged_at: string | null;
  engagement_score: number;
  bounce_count: number;
  last_bounce_at: string | null;
  last_bounce_type: "hard" | "soft" | "block" | "spam" | null;
  enriched_at: string | null;
  email_verified_at: string | null;
  email_status: string | null;
  apollo_id: string | null;
  archived_at: string | null;
  archive_reason:
    | "hard_bounce"
    | "soft_bounce"
    | "soft_bounce_threshold"
    | "domain_blocked"
    | "manual"
    | "unsubscribed"
    | "spam_complaint"
    | "stale_unengaged"
    | null;
  unsubscribe_token: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

export type ContactWithWorkspaceData = Contact & {
  workspace_data?: {
    lead_stage_id: string | null;
    workspace_notes: string | null;
    total_emails_sent: number;
    total_emails_opened: number;
    total_replies: number;
    last_contacted_at: string | null;
    is_excluded: boolean;
  } | null;
};

export type { ContactsSort } from "@/lib/contacts-constants";
export { CONTACTS_SORT_OPTIONS } from "@/lib/contacts-constants";
import type { ContactsSort } from "@/lib/contacts-constants";

export type ContactSegment =
  | "never_contacted"
  | "replied"
  | "bounced"
  | "stale_30d"
  | "archived"
  | "unverified"
  | "risky";

export type ContactsFilter = {
  search?: string;
  tags?: string[];
  status?: Contact["status"];
  priority?: Contact["priority"];
  lead_stage_id?: string;
  segment?: ContactSegment;
  sort_by?: ContactsSort;
};

export type ContactsListResult = {
  contacts: ContactWithWorkspaceData[];
  total: number;
};

// Segment/stage filters constrain columns on the embedded
// contact_workspace_data row. With a !left join PostgREST only filters the
// rows INSIDE the embed (parents survive with an empty embed), so those
// filters need !inner to actually exclude parent rows. Everything else keeps
// !left so contacts without workspace data still show up.
function cwdJoinFor(filter: ContactsFilter): "!inner" | "!left" {
  const needsInner =
    !!filter.lead_stage_id ||
    filter.segment === "never_contacted" ||
    filter.segment === "replied" ||
    filter.segment === "bounced" ||
    filter.segment === "stale_30d";
  return needsInner ? "!inner" : "!left";
}

// Strip PostgREST-reserved chars (`,()"`), which would break the .or()
// filter grammar and 400 the whole request.
function sanitizeSearchTerm(raw: string): string {
  return raw.replace(/[,()"]/g, " ").trim();
}

export async function listContacts(
  workspace: Workspace,
  filter: ContactsFilter = {},
  page = 0,
  pageSize = 50,
): Promise<ContactsListResult> {
  const supabase = await createClient();

  // Build with `any` to keep Supabase's chained-builder type-depth manageable.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let query: any = supabase
    .from("contacts")
    .select(
      `
      id, user_id, email, alt_emails, first_name, last_name, company, position,
      phone, company_phone, linkedin_url, instagram_url, facebook_url,
      twitter_url, city, website, notes, custom_fields, tags, status, source, priority,
      total_emails_sent_all_workspaces, total_opens_all_workspaces,
      total_replies_all_workspaces, last_contacted_at_any, last_engaged_at,
      engagement_score, bounce_count, last_bounce_at, last_bounce_type,
      enriched_at, email_verified_at, email_status, apollo_id,
      archived_at, archive_reason,
      unsubscribe_token, created_at, updated_at, deleted_at,
      workspace_data:contact_workspace_data${cwdJoinFor(filter)}(
        lead_stage_id, workspace_notes, total_emails_sent,
        total_emails_opened, total_replies, last_contacted_at, is_excluded
      )
    `,
      { count: "exact" },
    )
    .is("deleted_at", null)
    .eq("contact_workspace_data.workspace_id", workspace.id);

  // Archived contacts are hidden by default. Only the dedicated 'archived'
  // segment includes them (handled below).
  // Bounced contacts are auto-archived by suppression, so that segment must
  // see archived rows too or it is always empty.
  if (filter.segment !== "archived" && filter.segment !== "bounced") {
    query = query.is("archived_at", null);
  }

  if (filter.search) {
    const term = sanitizeSearchTerm(filter.search);
    // alt_emails::text gives us "{a@b.com,c@d.com}" so substring ilike works
    if (term) {
      query = query.or(
        `email.ilike.%${term}%,first_name.ilike.%${term}%,last_name.ilike.%${term}%,company.ilike.%${term}%,alt_emails::text.ilike.%${term}%`,
      );
    }
  }
  if (filter.tags && filter.tags.length > 0) {
    query = query.contains("tags", filter.tags);
  }
  if (filter.status) {
    query = query.eq("status", filter.status);
  }
  if (filter.priority) {
    query = query.eq("priority", filter.priority);
  }
  if (filter.lead_stage_id) {
    query = query.eq(
      "contact_workspace_data.lead_stage_id",
      filter.lead_stage_id,
    );
  }

  if (filter.segment) {
    switch (filter.segment) {
      case "never_contacted":
        query = query.is("contact_workspace_data.last_contacted_at", null);
        break;
      case "replied":
        query = query.gt("contact_workspace_data.total_replies", 0);
        break;
      case "bounced":
        // This workspace's bounces, not the account-wide contacts.status.
        query = query.gt("contact_workspace_data.total_bounces", 0);
        break;
      case "stale_30d": {
        const cutoff = new Date(
          Date.now() - 30 * 24 * 3600 * 1000,
        ).toISOString();
        query = query.lt("contact_workspace_data.last_contacted_at", cutoff);
        break;
      }
      case "archived":
        query = query.not("archived_at", "is", null);
        break;
      case "unverified":
        query = query.is("enriched_at", null);
        break;
      case "risky":
        query = query
          .not("enriched_at", "is", null)
          .is("email_verified_at", null);
        break;
    }
  }

  switch (filter.sort_by ?? "created_desc") {
    case "created_asc":
      query = query.order("created_at", { ascending: true });
      break;
    case "name_asc":
      query = query
        .order("first_name", { ascending: true, nullsFirst: false })
        .order("last_name", { ascending: true, nullsFirst: false });
      break;
    case "name_desc":
      query = query
        .order("first_name", { ascending: false, nullsFirst: false })
        .order("last_name", { ascending: false, nullsFirst: false });
      break;
    case "company_asc":
      query = query.order("company", { ascending: true, nullsFirst: false });
      break;
    // PostgREST can't order PARENT rows by an embedded (contact_workspace_data)
    // column — foreignTable ordering only sorts rows *inside* the embed, which
    // is a no-op here. Sort by the denormalized parent column
    // `last_contacted_at_any` instead, which tracks the most recent contact
    // across any workspace and gives a stable, correct order.
    case "last_contacted_desc":
      query = query.order("last_contacted_at_any", {
        ascending: false,
        nullsFirst: false,
      });
      break;
    case "last_contacted_asc":
      query = query.order("last_contacted_at_any", {
        ascending: true,
        nullsFirst: true,
      });
      break;
    case "created_desc":
    default:
      query = query.order("created_at", { ascending: false });
  }

  query = query.range(page * pageSize, (page + 1) * pageSize - 1);

  const { data, count, error } = await query;

  // Throw so contacts/error.tsx says "gagal" — an empty list here used to tell
  // the owner the workspace had no contacts and to import a CSV.
  if (error) throw new Error(`listContacts: ${error.message}`);

  // Supabase returns workspace_data as an array (because of the !left join);
  // flatten to a single object or null.
  const contacts = (data ?? []).map((c: Record<string, unknown>) => ({
    ...c,
    workspace_data: Array.isArray(c.workspace_data)
      ? (c.workspace_data[0] ?? null)
      : (c.workspace_data ?? null),
  })) as ContactWithWorkspaceData[];

  return { contacts, total: count ?? 0 };
}

export type ContactForExport = {
  email: string;
  alt_emails: string[];
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  position: string | null;
  phone: string | null;
  company_phone: string | null;
  linkedin_url: string | null;
  instagram_url: string | null;
  facebook_url: string | null;
  twitter_url: string | null;
  city: string | null;
  website: string | null;
  notes: string | null;
  tags: string[];
  status: string;
  priority: string;
  source: string | null;
  created_at: string;
  workspace_data: {
    lead_stage_id: string | null;
    workspace_notes: string | null;
    total_emails_sent: number | null;
    total_emails_opened: number | null;
    total_replies: number | null;
    last_contacted_at: string | null;
  } | null;
};

/**
 * Unpaginated fetch for CSV export. Mirrors listContacts filter logic
 * but returns ALL matching contacts and only the columns the export
 * needs (lighter payload).
 */
export async function listAllContactsForExport(
  workspace: Workspace,
  filter: ContactsFilter = {},
): Promise<ContactForExport[]> {
  const supabase = await createClient();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let query: any = supabase
    .from("contacts")
    .select(
      `email, alt_emails, first_name, last_name, company, position, phone,
       company_phone, linkedin_url, instagram_url, facebook_url, twitter_url, city,
       website, notes, tags, status, priority, source, created_at,
       workspace_data:contact_workspace_data${cwdJoinFor(filter)}(
         lead_stage_id, workspace_notes, total_emails_sent,
         total_emails_opened, total_replies, last_contacted_at
       )`,
    )
    .is("deleted_at", null)
    .eq("contact_workspace_data.workspace_id", workspace.id);

  // Bounced contacts are auto-archived by suppression, so that segment must
  // see archived rows too or it is always empty.
  if (filter.segment !== "archived" && filter.segment !== "bounced") {
    query = query.is("archived_at", null);
  }

  if (filter.search) {
    const term = sanitizeSearchTerm(filter.search);
    if (term) {
      query = query.or(
        `email.ilike.%${term}%,first_name.ilike.%${term}%,last_name.ilike.%${term}%,company.ilike.%${term}%,alt_emails::text.ilike.%${term}%`,
      );
    }
  }
  if (filter.tags && filter.tags.length > 0) {
    query = query.contains("tags", filter.tags);
  }
  if (filter.status) query = query.eq("status", filter.status);
  if (filter.priority) query = query.eq("priority", filter.priority);
  if (filter.lead_stage_id) {
    query = query.eq("contact_workspace_data.lead_stage_id", filter.lead_stage_id);
  }
  if (filter.segment) {
    switch (filter.segment) {
      case "never_contacted":
        query = query.is("contact_workspace_data.last_contacted_at", null);
        break;
      case "replied":
        query = query.gt("contact_workspace_data.total_replies", 0);
        break;
      case "bounced":
        // This workspace's bounces, not the account-wide contacts.status.
        query = query.gt("contact_workspace_data.total_bounces", 0);
        break;
      case "stale_30d": {
        const cutoff = new Date(
          Date.now() - 30 * 24 * 3600 * 1000,
        ).toISOString();
        query = query.lt("contact_workspace_data.last_contacted_at", cutoff);
        break;
      }
      case "archived":
        query = query.not("archived_at", "is", null);
        break;
      case "unverified":
        query = query.is("enriched_at", null);
        break;
      case "risky":
        query = query
          .not("enriched_at", "is", null)
          .is("email_verified_at", null);
        break;
    }
  }
  query = query.order("created_at", { ascending: false });

  // Supabase caps a single request at 1000 rows. Page through with .range()
  // until a short page signals the end — otherwise a >1000-contact export is
  // silently truncated to the newest 1000.
  const PAGE = 1000;
  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await query.range(offset, offset + PAGE - 1);
    if (error) {
      console.error("listAllContactsForExport error:", error);
      break;
    }
    const batch = (data ?? []) as Record<string, unknown>[];
    rows.push(...batch);
    if (batch.length < PAGE) break;
  }

  return rows.map((c) => ({
    ...c,
    workspace_data: Array.isArray(c.workspace_data)
      ? (c.workspace_data[0] ?? null)
      : (c.workspace_data ?? null),
  })) as ContactForExport[];
}

export async function getContactById(
  id: string,
): Promise<Contact | null> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("contacts")
    .select("*")
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle();

  // A failed read is not "not found" (that rendered a 404).
  if (error) throw new Error(`getContactById: ${error.message}`);
  return (data as Contact) ?? null;
}

export async function getContactCount(): Promise<number> {
  const supabase = await createClient();
  const { count, error } = await supabase
    .from("contacts")
    .select("id", { count: "exact", head: true })
    .is("deleted_at", null);

  if (error) throw new Error(`getContactCount: ${error.message}`);
  return count ?? 0;
}

export type ContactStats = {
  active_total: number;
  never_contacted: number;
  replied: number;
  bounced: number;
  stale_30d: number;
  archived: number;
  added_7d: number;
  opened: number;
};

/**
 * Workspace-scoped database composition stats for the Contacts page.
 *
 * Counts match listContacts() semantics: active segments exclude archived
 * & soft-deleted contacts via an inner join on `contacts`. Archived count
 * is user-scoped (cumulative pool, same as dashboard) so the user sees the
 * full damage across workspaces.
 */
export async function getContactStats(
  workspace: Workspace,
): Promise<ContactStats> {
  const supabase = await createClient();
  const cutoff30 = new Date(
    Date.now() - 30 * 24 * 3600 * 1000,
  ).toISOString();
  const cutoff7 = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();

  // Active base: cwd rows for this workspace whose underlying contact is
  // not archived and not soft-deleted. Inner join on `contacts` lets us
  // filter on contacts.* while still counting cwd rows.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const active = (): any =>
    supabase
      .from("contact_workspace_data")
      .select("id, contacts!inner(archived_at, deleted_at, status)", {
        count: "exact",
        head: true,
      })
      .eq("workspace_id", workspace.id)
      .is("contacts.archived_at", null)
      .is("contacts.deleted_at", null);

  const [
    activeTotalQ,
    neverQ,
    repliedQ,
    bouncedQ,
    staleQ,
    archivedQ,
    added7Q,
    openedQ,
  ] = await Promise.all([
    active(),
    active().is("last_contacted_at", null),
    active().gt("total_replies", 0),
    // Not active(): bounces are auto-archived, so the active base never holds them.
    supabase
      .from("contact_workspace_data")
      .select("id, contacts!inner(deleted_at)", { count: "exact", head: true })
      .eq("workspace_id", workspace.id)
      .is("contacts.deleted_at", null)
      .gt("total_bounces", 0),
    active().lt("last_contacted_at", cutoff30),
    // Archived is user-scoped (cumulative across workspaces), same
    // semantics as the dashboard's "Archived" tile.
    supabase
      .from("contacts")
      .select("id", { count: "exact", head: true })
      .eq("user_id", workspace.user_id)
      .is("deleted_at", null)
      .not("archived_at", "is", null),
    active().gte("created_at", cutoff7),
    active().gt("total_emails_opened", 0),
  ]);

  return {
    active_total: activeTotalQ.count ?? 0,
    never_contacted: neverQ.count ?? 0,
    replied: repliedQ.count ?? 0,
    bounced: bouncedQ.count ?? 0,
    stale_30d: staleQ.count ?? 0,
    archived: archivedQ.count ?? 0,
    added_7d: added7Q.count ?? 0,
    opened: openedQ.count ?? 0,
  };
}
