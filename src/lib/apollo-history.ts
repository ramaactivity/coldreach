// Pure helpers for the auto-source history (no Supabase import, so
// scripts/check-apollo-history.mjs can run them under plain node).

const WIB_OFFSET_MS = 7 * 3600 * 1000;

export type AutoSourceDay = {
  date: string; // YYYY-MM-DD (WIB)
  imported: number;
  credits: number;
  /** Contacts per persona; empty for days logged before persona names were. */
  personas: Record<string, number>;
};

export type CreditLogRow = { created_at: string; metadata: Record<string, unknown> | null };

/**
 * Was this credit log written by the hourly auto-source cron? Rows carry
 * source:"auto" since 2026-12-14; older rows are recognised by the cron's
 * minute (pg_cron "7 * * * *", a run ends within ~50 s).
 */
export function isAutoSourceRow(r: CreditLogRow): boolean {
  const src = r.metadata?.source;
  if (src !== undefined) return src === "auto";
  const min = new Date(r.created_at).getUTCMinutes();
  return min === 7 || min === 8;
}

/** Fold credit log rows into one entry per WIB day, newest first, gaps as zeros. */
export function foldAutoSourceDays(rows: CreditLogRow[], days: number, nowMs = Date.now()): AutoSourceDay[] {
  const wibDate = (ms: number) => new Date(ms + WIB_OFFSET_MS).toISOString().slice(0, 10);
  const out = Array.from({ length: days }, (_, i): AutoSourceDay => ({
    date: wibDate(nowMs - i * 864e5),
    imported: 0,
    credits: 0,
    personas: {},
  }));
  const byDate = new Map(out.map((d) => [d.date, d]));
  for (const r of rows) {
    if (!isAutoSourceRow(r)) continue;
    const day = byDate.get(wibDate(Date.parse(r.created_at)));
    if (!day) continue;
    const imported = Number(r.metadata?.imported) || 0;
    day.imported += imported;
    day.credits += Number(r.metadata?.count) || 0;
    const persona = r.metadata?.persona;
    if (typeof persona === "string" && imported > 0) {
      day.personas[persona] = (day.personas[persona] ?? 0) + imported;
    }
  }
  return out;
}
