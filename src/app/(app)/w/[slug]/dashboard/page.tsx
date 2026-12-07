import { notFound } from "next/navigation";
import Link from "next/link";
import {
  Send,
  Eye,
  MessageCircle,
  Inbox,
  Users,
  FileText,
  Sparkles,
  Plus,
  ExternalLink,
  Clock,
  Calendar,
  Target,
  AlertTriangle,
  SkipForward,
  Archive,
  ShieldAlert,
  Trophy,
  Wallet,
} from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { getWorkspaceBySlug } from "@/lib/workspaces";
import {
  getWorkspaceStats,
  getRecentReplies,
  getRecentActivity,
} from "@/lib/stats";
import { StatCard } from "@/components/ui/stat-card";
import { EmptyState } from "@/components/ui/empty-state";
import { Card } from "@/components/ui/card";
import { ButtonLink } from "@/components/ui/button";
import { HolidayNotice } from "@/components/holiday-notice";
import { ApolloCreditNotice } from "@/components/apollo-credit-notice";

export default async function WorkspaceDashboardPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const workspace = await getWorkspaceBySlug(slug);
  if (!workspace) notFound();

  const supabase = await createClient();
  const [stats, replies, activity, dealsRes, waitingRes] = await Promise.all([
    getWorkspaceStats(workspace.id),
    getRecentReplies(workspace.id, 8),
    getRecentActivity(workspace.id, 10),
    supabase
      .from("contact_workspace_data")
      .select("deal_value, deal_closed_at")
      .eq("workspace_id", workspace.id)
      .not("deal_closed_at", "is", null),
    supabase
      .from("campaign_recipients")
      .select("id", { count: "exact", head: true })
      .eq("workspace_id", workspace.id)
      .eq("status", "replied")
      .is("handled_at", null),
  ]);
  // Revenue view: deals recorded on contacts (Deal panel).
  const deals = (dealsRes.data ?? []) as Array<{ deal_value: number | string | null; deal_closed_at: string }>;
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const dealsThisMonth = deals.filter((d) => Date.parse(d.deal_closed_at) >= monthStart);
  const sumDeals = (list: typeof deals) => list.reduce((n, d) => n + (Number(d.deal_value) || 0), 0);
  const rupiah = (n: number) => `Rp${n.toLocaleString("id-ID")}`;
  const waitingReplies = waitingRes.count ?? 0;

  const formatTime = (t: string) => t.slice(0, 5);
  // One decimal: cold replies run ~0.1%, which rounded to a flat "0%".
  const pct = (n: number, d: number) =>
    d > 0 ? `${((n / d) * 100).toLocaleString("id-ID", { maximumFractionDigits: 1 })}%` : "0%";

  return (
    <div className="mx-auto w-full max-w-7xl px-6 py-8 lg:px-8">
      {/* Workspace hero — the one place the display (30px) title is used. */}
      <div className="mb-8">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="min-w-0">
            <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-border bg-surface px-2.5 py-1">
              <span className="inline-block size-1.5 rounded-full bg-accent" />
              <span className="label-eyebrow text-muted">
                {workspace.business_type}
              </span>
            </div>
            <h1 className="text-3xl font-semibold leading-tight tracking-[-0.02em] text-ink">
              {workspace.name}
            </h1>
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[12px] text-muted">
              <span className="inline-flex items-center gap-1.5">
                <Calendar className="h-3 w-3" />
                Sen-Jum
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Clock className="h-3 w-3" />
                {formatTime(workspace.schedule_start_time)} – {formatTime(workspace.schedule_end_time)} WIB
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Target className="h-3 w-3" />
                {workspace.daily_target}/hari target
              </span>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <QuickAction href={`/w/${slug}/inbox`} primary>
              <Inbox className="h-3.5 w-3.5" /> Balas calon klien
            </QuickAction>
            <QuickAction href={`/w/${slug}/queues/new`}>
              <Plus className="h-3.5 w-3.5" /> Antrean baru
            </QuickAction>
          </div>
        </div>
      </div>

      <HolidayNotice />
      <ApolloCreditNotice slug={slug} />

      {/* Hick/Miller: four numbers that drive a decision, in priority order.
          Replies waiting comes first — answering them is the day's main job. */}
      <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
        <Link href={`/w/${slug}/inbox`} className="block">
          <StatCard
            label="Balasan menunggu"
            value={waitingReplies.toLocaleString("id-ID")}
            icon={Inbox}
            tone={waitingReplies > 0 ? "red" : "default"}
            hint={waitingReplies > 0 ? "buka kotak masuk →" : "semua sudah ditangani"}
          />
        </Link>
        <StatCard
          label="Terkirim 7 hari"
          value={stats.sent_7d.toLocaleString("id-ID")}
          icon={Send}
          hint={`hari ini ${stats.sent_today.toLocaleString("id-ID")}${
            stats.quota_today ? ` dari kuota ${stats.quota_today.quota}` : " · akun email belum terhubung"
          }`}
        />
        <StatCard
          label="Dibalas 7 hari"
          value={stats.replied_7d.toLocaleString("id-ID")}
          icon={MessageCircle}
          hint={`${pct(stats.replied_7d, stats.sent_7d)} dari terkirim`}
        />
        <StatCard
          label="Bounce 7 hari"
          value={stats.bounced_7d.toLocaleString("id-ID")}
          icon={AlertTriangle}
          tone={stats.sent_7d > 0 && stats.bounced_7d / stats.sent_7d > 0.02 ? "red" : "default"}
          hint={`${pct(stats.bounced_7d, stats.sent_7d)} dari terkirim · sehat di bawah 2%`}
        />
      </div>

      {/* Everything else stays one click away instead of competing for attention. */}
      <details className="group mt-3.5 rounded-xl border border-border bg-surface">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between px-4 text-[13px] font-medium text-ink-secondary">
          Angka lainnya
          <span className="text-muted transition-transform group-open:rotate-180">▾</span>
        </summary>
        <div className="grid grid-cols-2 gap-3.5 border-t border-border p-3.5 lg:grid-cols-4">
          <StatCard label="Kontak" value={stats.contacts_total.toLocaleString("id-ID")} icon={Users} />
          <StatCard label="Template" value={stats.templates_total.toLocaleString("id-ID")} icon={FileText} />
          <StatCard label="Antrean aktif" value={stats.queues_active.toLocaleString("id-ID")} icon={Sparkles} />
          <StatCard
            label="Dibuka 7 hari"
            value={stats.opened_7d > 0 ? stats.opened_7d.toLocaleString("id-ID") : "—"}
            icon={Eye}
            hint={stats.opened_7d > 0 ? `${pct(stats.opened_7d, stats.sent_7d)} dari terkirim` : "tidak diukur di mode cold"}
          />
          <Link href={`/w/${slug}/contacts?segment=archived`} className="block">
            <StatCard label="Diarsipkan" value={stats.archived_total.toLocaleString("id-ID")} icon={Archive} hint="otomatis + manual" />
          </Link>
          <StatCard label="Dilewati" value={stats.skipped_total.toLocaleString("id-ID")} icon={SkipForward} hint="dobel / tidak aktif" />
          <StatCard
            label="Ditolak server 7 hari"
            value={stats.blocked_spam_7d.toLocaleString("id-ID")}
            icon={ShieldAlert}
            tone={stats.blocked_spam_7d > 0 ? "red" : "default"}
          />
          <StatCard label="Deal bulan ini" value={dealsThisMonth.length.toLocaleString("id-ID")} icon={Trophy} hint={rupiah(sumDeals(dealsThisMonth))} />
          <StatCard label="Nilai deal total" value={rupiah(sumDeals(deals))} icon={Wallet} hint={`${deals.length} deal sejak awal`} />
        </div>
      </details>

      {/* Two column: Replies + Activity */}
      <div className="mt-10 grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-ink">
              Balasan terbaru
            </h2>
            {replies.length > 0 && (
              <span className="text-xs text-muted">
                {replies.length} terbaru
              </span>
            )}
          </div>
          {replies.length === 0 ? (
            <EmptyState
              icon={MessageCircle}
              title="Belum ada balasan"
              description="Setelah lu kirim email dan ada yang membalas, mereka muncul di sini dan bisa langsung dibalas dari kotak masuk."
            />
          ) : (
            <Card className="overflow-hidden p-0">
              <ul className="divide-y divide-border">
                {replies.map((r) => (
                  <li
                    key={r.id}
                    className="flex items-center justify-between gap-3 px-5 py-3.5 transition-colors hover:bg-surface-sunken"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-info-soft text-info">
                        <MessageCircle className="h-3.5 w-3.5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-ink">
                          {r.contact_name ?? r.contact_email}
                          {r.contact_company && (
                            <span className="ml-1.5 font-normal text-muted">
                              · {r.contact_company}
                            </span>
                          )}
                        </p>
                        <p className="mt-0.5 text-xs text-muted">
                          {new Date(r.replied_at).toLocaleString("id-ID", {
                            dateStyle: "medium",
                            timeStyle: "short",
                          })}
                        </p>
                      </div>
                    </div>
                    {r.gmail_thread_id && (
                      <a
                        href={`https://mail.google.com/mail/u/0/#inbox/${r.gmail_thread_id}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-hover"
                      >
                        <ExternalLink className="h-3 w-3" />
                        <span className="hidden sm:inline">Gmail</span>
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>

        <div>
          <h2 className="mb-3 text-ink">
            Activity
          </h2>
          {activity.length === 0 ? (
            <Card className="p-5">
              <p className="text-center text-xs text-muted">
                Belum ada aktivitas.
              </p>
            </Card>
          ) : (
            <Card className="overflow-hidden p-0">
              <ul className="divide-y divide-border">
                {activity.map((a) => (
                  <li
                    key={a.id}
                    className="flex items-center gap-2.5 px-4 py-2.5 text-xs"
                  >
                    <span className="text-base leading-none">
                      {activityEmoji(a.activity_type)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-ink-secondary">
                      {describeActivity(a)}
                    </span>
                    <span className="shrink-0 text-faint">
                      {timeAgo(a.created_at)}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>

    </div>
  );
}

function QuickAction({
  href,
  primary,
  children,
}: {
  href: string;
  primary?: boolean;
  children: React.ReactNode;
}) {
  return (
    <ButtonLink href={href} variant={primary ? "primary" : "secondary"} size="sm">
      {children}
    </ButtonLink>
  );
}

function activityEmoji(type: string): string {
  switch (type) {
    case "email_sent":
      return "📧";
    case "email_opened":
      return "👁";
    case "email_replied":
      return "💬";
    case "email_out_of_office":
      return "🌴";
    case "queue_audience_graduated":
      return "🎓";
    case "queue_audience_reverted":
    case "queue_bounce_breaker":
      return "🛡";
    case "followup_sent":
      return "🔁";
    case "stage_changed":
      return "📋";
    default:
      return "•";
  }
}

function describeActivity(a: { activity_type: string; metadata: Record<string, unknown> }): string {
  switch (a.activity_type) {
    case "email_sent":
      return "Email terkirim";
    case "email_opened":
      return "Email dibuka";
    case "email_replied":
      return `Balasan dari ${(a.metadata.contact_email as string) ?? "kontak"}`;
    case "queue_audience_graduated":
      return `Queue lulus: sekarang kirim ke semua kontak (bounce ${(a.metadata.bounced as number) ?? 0}/${(a.metadata.sent as number) ?? 0} dalam 14 hari)`;
    case "queue_audience_reverted":
      return `Bounce naik (${(a.metadata.bounced as number) ?? 0}/${(a.metadata.sent as number) ?? 0} dalam 7 hari): queue kembali ke kontak terbukti`;
    case "queue_bounce_breaker":
      return `Rem bounce: ${(a.metadata.bounced as number) ?? 0}/${(a.metadata.sent as number) ?? 0} email hari ini bounce, queue dialihkan ke kontak terbukti`;
    case "email_out_of_office":
      return `${(a.metadata.contact_email as string) ?? "Kontak"} sedang cuti, follow-up ditunda sampai lewat ${(a.metadata.return_date as string) ?? "tanggal kembali"}${a.metadata.date_found ? "" : " (perkiraan)"}`;
    case "followup_sent":
      return `Follow-up terkirim`;
    case "stage_changed":
      return `Pindah ke tahap ${(a.metadata.new_stage_name as string) ?? "baru"}`;
    default:
      return a.activity_type;
  }
}

function timeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return "baru saja";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} mnt`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} jam`;
  return `${Math.floor(ms / 86_400_000)} hr`;
}
