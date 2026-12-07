// Client-safe types and constants for the import flow.
// Lives outside import-actions.ts because Next.js "use server" files
// may only export async functions.

export type SkippedReason =
  | "missing_email"
  | "invalid_email"
  | "duplicate_in_csv"
  | "duplicate_primary"
  | "duplicate_alt";

export const SKIPPED_REASON_LABEL: Record<SkippedReason, string> = {
  missing_email: "Email kosong",
  invalid_email: "Format email invalid",
  duplicate_in_csv: "Duplikat di CSV ini",
  duplicate_primary: "Sudah ada di database (primary)",
  duplicate_alt: "Sudah ada sebagai alt email kontak lain",
};

export type SkippedDetail = {
  rowIndex: number;
  email: string;
  reason: SkippedReason;
};

export type ImportRow = {
  email?: string;
  alt_emails?: string[];
  first_name?: string;
  last_name?: string;
  company?: string;
  position?: string;
  phone?: string;
  company_phone?: string;
  linkedin_url?: string;
  instagram_url?: string;
  facebook_url?: string;
  twitter_url?: string;
  city?: string;
  apollo_id?: string;
  email_status?: string;
  website?: string;
  notes?: string;
  tags?: string;
};

export type ImportRowWithIndex = ImportRow & { rowIndex: number };

export type AnalysisRow = {
  rowIndex: number;
  email?: string;
  alt_emails?: string[];
};

export type AnalysisResult = {
  totalRows: number;
  willImport: number;
  skipped: SkippedDetail[];
};

export type ChunkResult = {
  imported: number;
  /** Existing contacts whose empty fields (phone, LinkedIn…) were filled. */
  updated: number;
  skipped: SkippedDetail[];
  failed: number;
  errors: string[];
};

// --- CSV column mapping (pure; checked by scripts/check-import-mapping.mjs) ---

export const FIELD_OPTIONS = [
  { value: "", label: "— Skip —" },
  { value: "email", label: "Email (utama) *" },
  { value: "alt_email", label: "Email (alternate)" },
  { value: "first_name", label: "First name" },
  { value: "last_name", label: "Last name" },
  { value: "company", label: "Company" },
  { value: "position", label: "Position" },
  { value: "phone", label: "Phone (HP / direct)" },
  { value: "company_phone", label: "Telepon kantor" },
  { value: "linkedin_url", label: "LinkedIn" },
  { value: "instagram_url", label: "Instagram" },
  { value: "facebook_url", label: "Facebook" },
  { value: "twitter_url", label: "Twitter / X" },
  { value: "city", label: "Kota" },
  { value: "website", label: "Website" },
  { value: "email_status", label: "Email status (Apollo)" },
  { value: "apollo_id", label: "Apollo Contact Id" },
  { value: "notes", label: "Notes" },
  { value: "tags", label: "Tags (comma-separated)" },
] as const;

export type FieldKey = (typeof FIELD_OPTIONS)[number]["value"];

const FUZZY_MAP: Record<string, FieldKey> = {
  email: "email",
  "email address": "email",
  "email utama": "email",
  "primary email": "email",
  recipient: "email",
  "secondary mail": "alt_email",
  "secondary email": "alt_email",
  "alt email": "alt_email",
  "alternate email": "alt_email",
  "email 2": "alt_email",
  "email alternatif": "alt_email",
  "email kedua": "alt_email",
  "first name": "first_name",
  firstname: "first_name",
  "nama depan": "first_name",
  nama: "first_name",
  "last name": "last_name",
  lastname: "last_name",
  "nama belakang": "last_name",
  company: "company",
  perusahaan: "company",
  pt: "company",
  organization: "company",
  position: "position",
  jabatan: "position",
  title: "position",
  "job title": "position",
  phone: "phone",
  "no hp": "phone",
  telepon: "phone",
  whatsapp: "phone",
  website: "website",
  url: "website",
  notes: "notes",
  catatan: "notes",
  komentar: "notes",
  tags: "tags",
  tag: "tags",
  // Apollo CSV export headers (and ColdReach's own export, re-imported).
  "alt emails": "alt_email",
  "tertiary email": "alt_email",
  "company name": "company",
  "work direct phone": "phone",
  "mobile phone": "phone",
  "home phone": "phone",
  "other phone": "phone",
  "corporate phone": "company_phone",
  "company phone": "company_phone",
  "telepon kantor": "company_phone",
  "person linkedin url": "linkedin_url",
  "linkedin url": "linkedin_url",
  linkedin: "linkedin_url",
  "instagram url": "instagram_url",
  instagram: "instagram_url",
  "facebook url": "facebook_url",
  facebook: "facebook_url",
  "twitter url": "twitter_url",
  twitter: "twitter_url",
  city: "city",
  kota: "city",
  "email status": "email_status",
  "apollo contact id": "apollo_id",
  "apollo id": "apollo_id",
};

export function autoDetect(header: string): FieldKey {
  const normalized = header.trim().toLowerCase().replace(/[_-]/g, " ");
  return FUZZY_MAP[normalized] ?? "";
}

export function buildImportRows(
  rows: Record<string, string>[],
  mapping: Record<string, FieldKey>,
): ImportRowWithIndex[] {
  return rows.map((row, idx) => {
    const mapped: ImportRowWithIndex = { rowIndex: idx + 2 }; // +2: header + 1-based
    const altEmails: string[] = [];
    for (const [csvHeader, fieldKey] of Object.entries(mapping)) {
      if (!fieldKey) continue;
      if (fieldKey === "alt_email") {
        const cell = row[csvHeader];
        if (cell) {
          for (const part of cell.split(/[,;]/)) {
            const v = part.trim();
            if (v) altEmails.push(v);
          }
        }
      } else {
        // Several columns may feed one field (Apollo exports 4–5 phone
        // columns): first non-empty value wins, a blank never overwrites.
        const cell = row[csvHeader]?.trim();
        const rec = mapped as unknown as Record<string, string>;
        if (cell && !rec[fieldKey]) rec[fieldKey] = cell;
      }
    }
    if (altEmails.length > 0) mapped.alt_emails = altEmails;
    return mapped;
  });
}
