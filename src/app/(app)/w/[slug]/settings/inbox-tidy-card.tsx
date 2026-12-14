"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Notice } from "@/components/ui/notice";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { Toggle } from "@/components/ui/toggle";
import { useConfirm } from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast-provider";
import {
  checkInboxBacklog,
  cleanInboxBacklog,
  setInboxTidy,
  undoInboxBacklog,
} from "./inbox-tidy-actions";

type Counts = { bounce: number; ooo: number; promo: number; waiting: number; capped: boolean };
type LastRun = { at: string; archived: number } | null;

const fmt = (n: number) => n.toLocaleString("id-ID");
const fmtDate = (iso: string) =>
  new Date(iso).toLocaleString("id-ID", {
    weekday: "long",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Jakarta",
  });
// A run is a handful of 40-second rounds; this only stops a runaway loop.
const MAX_ROUNDS = 30;

export function InboxTidyCard({
  slug,
  email,
  autoTidy,
  lastRun,
}: {
  slug: string;
  email: string;
  autoTidy: boolean;
  lastRun: LastRun;
}) {
  const router = useRouter();
  const confirm = useConfirm();
  const [auto, setAuto] = useState(autoTidy);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [countError, setCountError] = useState<string | null>(null);
  const [running, setRunning] = useState<{ done: number } | null>(null);
  const [result, setResult] = useState<{ archived: number; labelled: number } | null>(null);
  const [undoing, setUndoing] = useState(false);

  const load = useCallback(async () => {
    const res = await checkInboxBacklog(slug);
    if (res.ok) {
      setCounts(res);
      setCountError(null);
    } else {
      setCountError(res.error);
    }
  }, [slug]);

  // Count on open: state is only set after the server answers.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const toArchive = counts ? counts.bounce + counts.ooo + counts.promo : 0;

  async function handleToggle(next: boolean) {
    setAuto(next);
    const res = await setInboxTidy(slug, next);
    if (!res.ok) {
      setAuto(!next);
      toast.error("Gagal mengubah setelan", { description: res.error });
    }
  }

  async function handleClean() {
    if (!counts) return;
    const ok = await confirm({
      title: `Beresin ${fmt(toArchive)} email?`,
      description:
        "Bounce, balasan otomatis, iklan, notifikasi, dan tawaran vendor dipindah dari inbox ke label ColdReach. Tidak ada yang dihapus, dan semuanya bisa dikembalikan.",
      confirmLabel: "Beresin",
    });
    if (!ok) return;
    const runId = crypto.randomUUID();
    let archived = 0;
    let labelled = 0;
    setResult(null);
    setRunning({ done: 0 });
    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const res = await cleanInboxBacklog(slug, runId);
        if (!res.ok) {
          toast.error("Beresin berhenti di tengah jalan", {
            description: `${res.error} ${fmt(archived)} email sudah dirapikan dan tetap bisa dikembalikan.`,
          });
          return;
        }
        archived += res.archived;
        labelled += res.labelled;
        setRunning({ done: archived });
        if (res.done) {
          setResult({ archived, labelled });
          return;
        }
      }
    } finally {
      setRunning(null);
      router.refresh();
      void load();
    }
  }

  async function handleUndo() {
    if (!lastRun) return;
    const ok = await confirm({
      title: "Kembalikan ke inbox?",
      description: `${fmt(lastRun.archived)} email dari bersih-bersih terakhir kembali ke inbox. Statusnya tetap sudah dibaca.`,
      confirmLabel: "Kembalikan",
    });
    if (!ok) return;
    setUndoing(true);
    const res = await undoInboxBacklog(slug);
    setUndoing(false);
    if (!res.ok) {
      toast.error("Gagal mengembalikan", { description: res.error });
      return;
    }
    setResult(null);
    toast.success(`${fmt(res.restored)} email kembali ke inbox`);
    router.refresh();
    void load();
  }

  const rows = counts
    ? [
        { label: "Bounce & gagal kirim", value: counts.bounce, note: "Diarsip ke label ColdReach/5 Bounce" },
        { label: "Balasan otomatis (cuti)", value: counts.ooo, note: "Diarsip ke label ColdReach/3 Cuti - Nanti" },
        {
          label: "Iklan & notifikasi",
          value: counts.promo,
          note: "Diarsip ke label ColdReach/6 Iklan & Notifikasi. Email Penting, soal uang, OTP, dan pelamar kerja tetap di inbox",
        },
        {
          label: "Balasan prospek belum dibalas",
          value: counts.waiting,
          note: "Diberi label ColdReach/1 Perlu Dibalas, tetap di inbox",
        },
      ]
    : [];

  return (
    <Card className="divide-y divide-border">
      <div className="flex items-start justify-between gap-4 p-5">
        <div className="min-w-0">
          <label htmlFor="inbox-tidy-auto" className="text-sm font-medium text-ink">
            Rapikan email baru otomatis
          </label>
          <p className="mt-0.5 text-[13px] leading-relaxed text-muted">
            {auto
              ? "Bounce keluar dari inbox begitu terdeteksi (dicek tiap 30 menit). Balasan otomatis, iklan, notifikasi, dan tawaran vendor dirapikan tiap pagi jam 07.00. Balasan prospek diberi label begitu masuk; email lain yang menunggu jawaban (klien, undangan tender) diberi label tiap pagi."
              : "Mati. Email baru dibiarkan apa adanya di inbox."}
          </p>
        </div>
        <Toggle
          id="inbox-tidy-auto"
          checked={auto}
          onCheckedChange={handleToggle}
          aria-label="Rapikan email baru otomatis"
          className="mt-0.5"
        />
      </div>

      <div className="p-5">
        <p className="text-sm font-medium text-ink">Tumpukan lama di {email}</p>

        {countError ? (
          <Notice
            tone="danger"
            className="mt-3"
            title="Tumpukan belum bisa dihitung"
            action={
              <Button variant="ghost" size="sm" onClick={() => void load()}>
                Coba lagi
              </Button>
            }
          >
            {countError}
          </Notice>
        ) : !counts ? (
          <div className="mt-3 space-y-2" aria-label="Menghitung tumpukan">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : (
          <dl className="mt-3 divide-y divide-border rounded-lg border border-border">
            {rows.map((r) => (
              <div key={r.label} className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="min-w-0">
                  <dt className="text-sm text-ink">{r.label}</dt>
                  <dd className="mt-0.5 text-[13px] text-muted">{r.note}</dd>
                </div>
                <dd className="shrink-0 text-base font-semibold tabular-nums text-ink">
                  {fmt(r.value)}
                  {counts.capped && r.value >= 10_000 ? "+" : ""}
                </dd>
              </div>
            ))}
          </dl>
        )}

        <p className="mt-3 text-[13px] leading-relaxed text-muted">
          Diarsip artinya keluar dari inbox, bukan dihapus: tetap ada di &ldquo;Semua email&rdquo;
          dan bisa dicari. Email yang diberi bintang atau label sendiri tidak disentuh.
        </p>

        {running && (
          <div className="mt-4" aria-live="polite">
            <Progress variant="task" value={running.done} cap={Math.max(toArchive, running.done, 1)} />
            <p className="mt-2 text-[13px] text-muted tabular-nums">
              Merapikan… {fmt(running.done)} dari ±{fmt(toArchive)} email
            </p>
          </div>
        )}

        {result && !running && (
          <p className="mt-4 flex items-center gap-2 text-sm text-success-text" aria-live="polite">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {fmt(result.archived)} email dirapikan
            {result.labelled > 0 && `, ${fmt(result.labelled)} balasan ditandai Perlu Dibalas`}.
          </p>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-3">
          <Button
            onClick={handleClean}
            loading={!!running}
            disabled={!counts || !!running || undoing || toArchive === 0}
          >
            {counts && toArchive === 0
              ? "Inbox sudah bersih"
              : `Beresin ${counts ? fmt(toArchive) : ""} email`}
          </Button>
          {lastRun && !running && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
              {!result && (
                <span>
                  Terakhir {fmtDate(lastRun.at)}: {fmt(lastRun.archived)} email.
                </span>
              )}
              <Button variant="ghost" size="sm" onClick={handleUndo} loading={undoing} disabled={undoing}>
                <RotateCcw className="h-3.5 w-3.5" />
                Kembalikan
              </Button>
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}
