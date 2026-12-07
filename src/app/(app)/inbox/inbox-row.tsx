"use client";

import { useState, useTransition } from "react";
import {
  Reply,
  CheckCircle2,
  Clock,
  Mail,
  Building2,
  RotateCcw,
  Loader2,
  AlarmClock,
} from "lucide-react";
import type { InboxItem, InboxTab } from "@/lib/inbox";
import {
  accentFromColorTheme,
  type PipelineStage,
} from "@/lib/workspace-constants";
import { Select, SelectItem } from "@/components/ui/select";
import { toast } from "@/components/ui/toast-provider";
import {
  markHandled,
  unmarkHandled,
  snoozeReply,
  unsnooze,
  updateInboxStage,
} from "./actions";

type Props = {
  item: InboxItem;
  stages: PipelineStage[];
  tab: InboxTab;
  slug: string | null;
  showWorkspace: boolean;
};

const SNOOZE_OPTIONS = [
  { label: "1 jam", hours: 1 },
  { label: "4 jam", hours: 4 },
  { label: "Besok pagi", hours: 16 },
  { label: "3 hari", hours: 72 },
  { label: "1 minggu", hours: 168 },
];

function formatRelative(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diffMs / 60_000);
  if (min < 1) return "baru saja";
  if (min < 60) return `${min} menit lalu`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} jam lalu`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} hari lalu`;
  return new Date(iso).toLocaleDateString("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Jakarta",
  });
}

function formatUntil(iso: string): string {
  const diffMs = new Date(iso).getTime() - Date.now();
  if (diffMs <= 0) return "siap";
  const hr = Math.floor(diffMs / 3_600_000);
  if (hr < 1) {
    const min = Math.max(1, Math.floor(diffMs / 60_000));
    return `${min} menit lagi`;
  }
  if (hr < 24) return `${hr} jam lagi`;
  const day = Math.floor(hr / 24);
  return `${day} hari lagi`;
}


// What the reply classifier said, as a glanceable badge.
const CLASS_BADGE: Record<string, { label: string; className: string }> = {
  interested: { label: "Tertarik", className: "bg-success-soft text-success-text" },
  question: { label: "Bertanya", className: "bg-info-soft text-info-text" },
  out_of_office: { label: "Cuti / OOO", className: "bg-surface-sunken text-muted" },
  not_interested: { label: "Tidak tertarik", className: "bg-surface-sunken text-muted" },
  unsubscribe_request: { label: "Minta berhenti", className: "bg-danger-soft text-danger-text" },
};

export function InboxRow({ item, stages, tab, slug, showWorkspace }: Props) {
  const [pending, startTransition] = useTransition();
  const [stageId, setStageId] = useState<string>(item.lead_stage_id ?? "");
  const [showSnooze, setShowSnooze] = useState(false);

  const stage = stages.find((s) => s.id === stageId);
  const displayName = item.contact_name ?? item.contact_email;
  const initial = (item.contact_name ?? item.contact_email)[0]?.toUpperCase() ?? "?";

  // Reply from the mailbox the thread lives in. Gmail's /u/0 is just the first
  // account signed in to the browser — with 4 sender accounts it often opened
  // the wrong inbox. SMTP senders have no web thread: fall back to mailto.
  const replyUrl =
    item.sender_provider === "gmail" && item.gmail_thread_id && item.sender_email
      ? `https://mail.google.com/mail/u/${encodeURIComponent(item.sender_email)}/#all/${item.gmail_thread_id}`
      : `mailto:${item.contact_email}?subject=${encodeURIComponent(
          item.subject ? (/^re:/i.test(item.subject) ? item.subject : `Re: ${item.subject}`) : "",
        )}`;

  function onStageChange(newId: string) {
    const prev = stageId;
    setStageId(newId);
    startTransition(async () => {
      const res = await updateInboxStage(
        item.contact_id,
        item.workspace_id,
        newId,
        slug,
      );
      if (!res.ok) {
        // Roll the dropdown back so it never shows a stage the server rejected.
        setStageId(prev);
        toast.error("Gagal mengubah tahap", { description: res.error });
      }
    });
  }

  function onMarkHandled() {
    startTransition(async () => {
      const res = await markHandled(item.id, slug);
      if (!res.ok) toast.error("Gagal menandai selesai", { description: res.error });
    });
  }

  function onUnmark() {
    startTransition(async () => {
      const res = await unmarkHandled(item.id, slug);
      if (!res.ok) toast.error("Gagal membuka kembali", { description: res.error });
    });
  }

  function onSnooze(hours: number) {
    setShowSnooze(false);
    startTransition(async () => {
      const res = await snoozeReply(item.id, hours, slug);
      if (!res.ok) toast.error("Gagal menunda", { description: res.error });
    });
  }

  function onUnsnooze() {
    startTransition(async () => {
      const res = await unsnooze(item.id, slug);
      if (!res.ok) toast.error("Gagal membatalkan tunda", { description: res.error });
    });
  }

  return (
    <li
      className={`group relative px-5 py-4 transition-all ${
        pending ? "opacity-60" : ""
      } hover:bg-surface-sunken/80`}
    >
      <div className="flex items-start gap-3">
        {/* Avatar */}
        <div
          data-accent={accentFromColorTheme(item.workspace_color)}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-semibold uppercase text-accent-fg ring-2 ring-surface"
        >
          {initial}
        </div>

        {/* Main info */}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <p className="truncate text-sm font-semibold text-ink">
              {displayName}
            </p>
            {showWorkspace && item.workspace_name && (
              <span
                data-accent={accentFromColorTheme(item.workspace_color)}
                className="inline-flex items-center gap-1 rounded-full border-l-2 border-l-accent bg-surface-sunken px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted"
              >
                {item.workspace_name}
              </span>
            )}
            {item.reply_classification && CLASS_BADGE[item.reply_classification] && (
              <span
                className={`inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ${CLASS_BADGE[item.reply_classification].className}`}
              >
                {CLASS_BADGE[item.reply_classification].label}
              </span>
            )}
            {tab === "snoozed" && item.snoozed_until && (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-warning-text">
                <AlarmClock className="h-2.5 w-2.5" />
                {formatUntil(item.snoozed_until)}
              </span>
            )}
            {tab === "handled" && item.handled_at && (
              <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-success-text">
                <CheckCircle2 className="h-2.5 w-2.5" />
                Selesai {formatRelative(item.handled_at)}
              </span>
            )}
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted">
            {item.contact_company && (
              <span className="inline-flex items-center gap-1">
                <Building2 className="h-3 w-3" />
                {item.contact_company}
                {item.contact_position && (
                  <span className="text-faint">
                    · {item.contact_position}
                  </span>
                )}
              </span>
            )}
            <span className="inline-flex items-center gap-1">
              <Mail className="h-3 w-3" />
              {item.contact_email}
            </span>
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3 w-3" />
              Membalas {formatRelative(item.replied_at)}
            </span>
          </div>

          {item.reply_snippet && (
            <p className="mt-2 line-clamp-3 whitespace-pre-wrap border-l-2 border-border pl-3 text-[13px] leading-relaxed text-ink-secondary">
              {item.reply_snippet}
            </p>
          )}

          {/* Stage selector + actions row */}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="w-[160px]">
              <Select
                value={stageId}
                onValueChange={onStageChange}
                disabled={pending || stages.length === 0}
                size="sm"
                placeholder="Pilih tahap"
                dotColor={stage?.color}
              >
                {stages.map((s) => (
                  <SelectItem key={s.id} value={s.id} dotColor={s.color}>
                    {s.name}
                  </SelectItem>
                ))}
              </Select>
            </div>

            {/* View contact */}
            {item.workspace_slug && (
              <a
                href={`/w/${item.workspace_slug}/contacts/${item.contact_id}`}
                className="inline-flex h-9 sm:h-7 items-center gap-1 rounded-md border border-border bg-surface px-2 text-xs font-medium text-muted transition-colors hover:bg-surface-sunken hover:text-ink"
              >
                Detail
              </a>
            )}

            <span className="grow" />

            {/* Tab-specific actions */}
            {tab === "pending" && (
              <>
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setShowSnooze((v) => !v)}
                    disabled={pending}
                    className="inline-flex h-9 sm:h-7 items-center gap-1 rounded-md border border-border bg-surface px-2 text-xs font-medium text-muted transition-colors hover:bg-surface-sunken hover:text-ink"
                  >
                    <AlarmClock className="h-3 w-3" />
                    Tunda
                  </button>
                  {showSnooze && (
                    <div className="absolute right-0 top-full z-20 mt-1 w-36 overflow-hidden rounded-lg border border-border bg-surface py-1 shadow-lg">
                      {SNOOZE_OPTIONS.map((opt) => (
                        <button
                          key={opt.hours}
                          type="button"
                          onClick={() => onSnooze(opt.hours)}
                          className="block w-full px-3 py-1.5 text-left text-xs text-ink-secondary transition-colors hover:bg-surface-sunken"
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={onMarkHandled}
                  disabled={pending}
                  className="inline-flex h-9 sm:h-7 items-center gap-1 rounded-md border border-border bg-surface px-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-sunken disabled:opacity-50"
                >
                  {pending ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-3 w-3" />
                  )}
                  Tandai selesai
                </button>
              </>
            )}

            {tab !== "handled" && (
              <a
                href={replyUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={item.sender_email ? `Balas dari ${item.sender_email}` : undefined}
                className="inline-flex h-9 sm:h-7 items-center gap-1 rounded-md bg-action px-3 text-xs font-semibold text-on-action transition-colors hover:bg-action-hover"
              >
                <Reply className="h-3 w-3" />
                Balas
              </a>
            )}

            {tab === "snoozed" && (
              <button
                type="button"
                onClick={onUnsnooze}
                disabled={pending}
                className="inline-flex h-9 sm:h-7 items-center gap-1 rounded-md border border-border bg-surface px-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-sunken"
              >
                <RotateCcw className="h-3 w-3" />
                Batal tunda
              </button>
            )}

            {tab === "handled" && (
              <button
                type="button"
                onClick={onUnmark}
                disabled={pending}
                className="inline-flex h-9 sm:h-7 items-center gap-1 rounded-md border border-border bg-surface px-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-sunken"
              >
                <RotateCcw className="h-3 w-3" />
                Buka lagi
              </button>
            )}
          </div>
        </div>
      </div>
    </li>
  );
}
