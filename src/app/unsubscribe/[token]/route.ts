import { NextResponse, type NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";

// Public endpoint. Two ways in:
//  - GET: a person clicked the footer link. Opening the link must NOT
//    unsubscribe: corporate mail-security scanners (Safe Links, Mimecast…)
//    open every link in inbound mail, and they were unsubscribing ~85% of our
//    "unsubscribes" within minutes of sending (audit 2026-12-07). GET only
//    shows a confirmation page; its button POSTs back here.
//  - POST: the confirm button above, or Gmail/Outlook's one-click button via
//    List-Unsubscribe-Post (RFC 8058). Scanners don't POST.

type Contact = {
  id: string;
  user_id: string;
  email: string;
  status: string;
  archived_at: string | null;
};

const TOKEN_RE = /^[0-9a-f-]{36}$/i;

async function findContact(token: string): Promise<Contact | null> {
  if (!token || !TOKEN_RE.test(token)) return null;
  const { data } = await createAdminClient()
    .from("contacts")
    .select("id, user_id, email, status, archived_at")
    .eq("unsubscribe_token", token)
    .maybeSingle();
  return (data as Contact | null) ?? null;
}

const isUnsubscribed = (c: Contact) => c.status === "unsubscribed" && !!c.archived_at;

/** Name the recipient knows us by: the brand of the workspace that last emailed them. */
async function senderBrand(contactId: string): Promise<string> {
  const admin = createAdminClient();
  const { data: last } = await admin
    .from("campaign_recipients")
    .select("workspace:workspaces(name, signature_data)")
    .eq("contact_id", contactId)
    .not("sent_at", "is", null)
    .order("sent_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const ws = (last as { workspace: { name: string; signature_data: { company?: string } | null } | null } | null)
    ?.workspace;
  return ws?.signature_data?.company?.trim() || ws?.name || "kami";
}

async function unsubscribe(c: Contact, source: "confirm_page" | "one_click", req: NextRequest) {
  if (isUnsubscribed(c)) return;
  const admin = createAdminClient();
  const nowIso = new Date().toISOString();
  await admin
    .from("contacts")
    .update({ status: "unsubscribed", archived_at: c.archived_at ?? nowIso, archive_reason: "unsubscribed" })
    .eq("id", c.id);
  await admin
    .from("queue_recipients")
    .update({ status: "skipped" })
    .eq("contact_id", c.id)
    .eq("status", "pending");
  await admin.from("activity_log").insert({
    user_id: c.user_id,
    activity_type: "contact_unsubscribed",
    entity_type: "contact",
    entity_id: c.id,
    // source + user agent let us tell people from machines later.
    metadata: { email: c.email, source, user_agent: req.headers.get("user-agent") ?? null },
  });
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const P = "margin:0 0 8px;color:#52525b;font-size:14px;line-height:1.5;";

function page(heading: string, body: string, brand: string | null): NextResponse {
  const title = brand ? `${heading} — ${brand}` : heading;
  return new NextResponse(
    `<!doctype html>
<html lang="id"><head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>${esc(title)}</title>
</head>
<body style="margin:0;background:#fafafa;font-family:-apple-system,system-ui,sans-serif;">
  <div style="display:flex;min-height:100vh;align-items:center;justify-content:center;padding:48px 16px;">
    <div style="width:100%;max-width:460px;background:#fff;border:1px solid #e4e4e7;border-radius:16px;padding:32px;box-shadow:0 1px 3px rgba(0,0,0,0.04);">
      <h1 style="margin:0 0 8px;font-size:18px;font-weight:600;color:#09090b;">${esc(heading)}</h1>
      ${body}
    </div>
  </div>
</body></html>`,
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

const invalidPage = () =>
  page(
    "Tautan tidak valid",
    `<p style="${P}">Tautan ini sudah tidak berlaku atau tidak lengkap. Kalau Anda ingin berhenti menerima email, cukup balas email terakhir yang Anda terima.</p>`,
    null,
  );

function donePage(c: Contact, brand: string) {
  return page(
    "Anda sudah berhenti berlangganan",
    `<p style="${P}"><strong style="color:#18181b;">${esc(c.email)}</strong> tidak akan menerima email lagi dari ${esc(brand)}.</p>
     <p style="margin:16px 0 0;color:#71717a;font-size:12px;line-height:1.5;">Kalau ini tidak sengaja, balas email terakhir dari kami dan kami aktifkan kembali.</p>`,
    brand,
  );
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const c = await findContact(token);
  if (!c) return invalidPage();
  const brand = await senderBrand(c.id);
  if (isUnsubscribed(c)) return donePage(c, brand);
  return page(
    "Berhenti menerima email?",
    `<p style="${P}"><strong style="color:#18181b;">${esc(c.email)}</strong> tidak akan menerima email lagi dari ${esc(brand)}.</p>
     <form method="post" style="margin:20px 0 0;">
       <input type="hidden" name="confirm" value="1" />
       <button type="submit" style="width:100%;min-height:44px;border:0;border-radius:9999px;background:#18181b;color:#fff;font-size:14px;font-weight:600;cursor:pointer;">Ya, berhentikan</button>
     </form>
     <p style="margin:12px 0 0;color:#71717a;font-size:12px;line-height:1.5;">Kalau tidak jadi, tutup saja halaman ini.</p>`,
    brand,
  );
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const form = await req.formData().catch(() => null);
  const fromPage = form?.get("confirm") === "1";
  const c = await findContact(token);
  if (!c) {
    return fromPage ? invalidPage() : new NextResponse("Not Found", { status: 404 });
  }
  await unsubscribe(c, fromPage ? "confirm_page" : "one_click", req);
  if (!fromPage) {
    // Gmail/Outlook one-click just wants a 200.
    return new NextResponse("OK", { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  return donePage({ ...c, status: "unsubscribed", archived_at: c.archived_at ?? new Date().toISOString() }, await senderBrand(c.id));
}
