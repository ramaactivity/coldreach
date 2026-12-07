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
  // Optional, set by the auto-sourcer's curated personas (not edited in the UI):
  employeeRanges?: string[]; // Apollo ranges, e.g. ["51,200","201,500"]
  queueWorkspaces?: string[]; // workspace slugs whose send queues get the verified leads
};

// Contact tag per persona, e.g. "apollo:tiska-sekretaris-purchasing", so a
// queue/segment can target one persona's leads later.
export function personaTag(p: ApolloPersona): string {
  const slug = p.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `apollo:${slug || p.id}`;
}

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
    employeeRanges: p.employeeRanges?.length ? p.employeeRanges : undefined,
  };
}
