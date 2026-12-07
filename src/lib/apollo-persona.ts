// Pure helpers shared by the Discover UI (client) and the auto-source cron
// (server): how a saved persona turns into Apollo search criteria.
import type { ApolloSearchCriteria } from "@/lib/apollo";

export type ApolloPersona = {
  id: string;
  name: string;
  titles: string;
  locations: string;
  keywords: string;
  netNewOnly: boolean;
};

export function splitList(s: string): string[] {
  return s
    .split(/[,\n]/)
    .map((t) => t.trim())
    .filter(Boolean);
}

// City names → "City, Indonesia" so Apollo never matches a same-named city
// abroad. Drops a bare "indonesia" token and won't double-append.
export function buildLocations(cities: string[]): string[] {
  const out = cities
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => t.toLowerCase() !== "indonesia")
    .map((t) => (/indonesia/i.test(t) ? t : `${t}, Indonesia`));
  return Array.from(new Set(out));
}

export function personaToCriteria(p: ApolloPersona): ApolloSearchCriteria {
  return {
    titles: splitList(p.titles ?? ""),
    locations: buildLocations(splitList(p.locations ?? "")),
    keywords: splitList(p.keywords ?? "").join(" "),
    netNewOnly: p.netNewOnly !== false,
  };
}
