import { Card } from "@/components/ui/card";
import type { AutoSourceDay } from "@/lib/apollo-credits";

const fmt = (n: number) => n.toLocaleString("id-ID");
const dayLabel = new Intl.DateTimeFormat("id-ID", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

/** Daily totals of the hourly Apollo auto-source cron, newest first. */
export function AutoSourceHistory({ days }: { days: AutoSourceDay[] }) {
  // Zero days before the first pull are "cron didn't exist yet", not "pulled 0".
  let last = days.length - 1;
  while (last >= 0 && days[last].credits === 0) last--;
  const shown = days.slice(0, last + 1);
  if (shown.length === 0) return null;

  const total = shown.reduce((n, d) => n + d.imported, 0);
  const max = Math.max(1, ...shown.map((d) => d.imported));

  return (
    <Card className="overflow-hidden p-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-5 pt-4 pb-3">
        <h2 className="text-[15px] font-semibold text-ink">Tarik lead otomatis per hari</h2>
        <p className="text-xs text-muted">
          <span className="tabular font-medium text-ink-secondary">{fmt(total)}</span> kontak dalam{" "}
          {shown.length} hari terakhir
        </p>
      </div>
      <div className="grid grid-cols-[6.5rem_minmax(0,1fr)_4.5rem_4rem] items-center gap-x-3 border-y border-border bg-surface-sunken px-5 py-2 text-xs font-semibold uppercase tracking-wider text-faint">
        <span>Hari</span>
        <span />
        <span className="text-right">Kontak</span>
        <span className="text-right">Kredit</span>
      </div>
      <ul className="divide-y divide-border">
        {shown.map((d, i) => {
          const personas = Object.entries(d.personas).sort((a, b) => b[1] - a[1]);
          return (
            <li key={d.date} className="px-5 py-2.5">
              <div className="grid grid-cols-[6.5rem_minmax(0,1fr)_4.5rem_4rem] items-center gap-x-3 text-sm">
                <span className={i === 0 ? "font-medium text-ink" : "text-ink-secondary"}>
                  {i === 0 ? "Hari ini" : dayLabel.format(new Date(`${d.date}T12:00:00Z`))}
                </span>
                <span className="h-1.5 overflow-hidden rounded-full bg-surface-sunken" aria-hidden>
                  <span
                    className="block h-full rounded-full bg-warning"
                    style={{ width: `${(d.imported / max) * 100}%` }}
                  />
                </span>
                <span className={`tabular text-right ${d.imported ? "font-medium text-ink" : "text-faint"}`}>
                  {d.imported ? fmt(d.imported) : "–"}
                </span>
                <span className="tabular text-right text-muted">{d.credits ? fmt(d.credits) : "–"}</span>
              </div>
              {personas.length > 0 && (
                <p className="mt-1 pl-[calc(6.5rem+0.75rem)] text-xs leading-relaxed text-faint max-sm:pl-0">
                  {personas.map(([name, n]) => `${name} ${fmt(n)}`).join(" · ")}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      <p className="px-5 py-3 text-xs leading-relaxed text-faint">
        Dari tarikan otomatis tiap jam; import manual di halaman ini tidak dihitung. Kredit bisa lebih dari
        kontak karena kontak yang ternyata sudah ada tetap memakai kredit. Hari kosong: kredit bulan itu habis
        atau semua persona sudah tertarik.
      </p>
    </Card>
  );
}
