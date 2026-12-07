/**
 * Workspace email signature — structured data + email-safe renderers.
 *
 * Stored in workspaces.signature_data (jsonb). One source of truth for
 * both the HTML version (appended to multipart/alternative HTML part)
 * and the plain text version (appended to plain part with the RFC 3676
 * "-- " separator so Gmail can collapse it).
 *
 * Email HTML rules of the road, baked into the renderer below:
 *   - Table-based layout (no flexbox/grid)
 *   - Inline CSS only (no <style> blocks — Gmail strips them in some surfaces)
 *   - No SVG, no data: URLs in <img> (Gmail strips)
 *   - All images are external HTTPS PNG
 *   - Logos use the workspace-logos public bucket
 *   - Real brand icons come from cdn.simpleicons.org via the images.weserv.nl
 *     proxy which serves them as PNG (Gmail-friendly). Both services have
 *     years-long uptime track records; if either ever flakes we can swap
 *     in pre-baked PNGs under /public/email-icons/ without touching the
 *     data model.
 */

export type SocialPlatform =
  | "instagram"
  | "facebook"
  | "linkedin"
  | "twitter"
  | "youtube"
  | "tiktok"
  | "threads"
  | "pinterest"
  | "custom";

export type SignatureSocial = {
  platform: SocialPlatform;
  url: string;
  /** Optional display label, e.g. "@handle" or "/in/company". Not rendered
   *  in the icon (we use the brand mark) but shown in plain text + editor. */
  label?: string;
};

export type SignatureData = {
  name?: string;
  title?: string;
  company?: string;
  email?: string;
  phone?: string;
  /** Raw digits incl. country code, e.g. "628123456789". We auto-link to wa.me. */
  whatsapp?: string;
  website?: string;
  /** HTTPS URL to a hosted PNG/JPG/WebP. Any aspect ratio — renderer
   *  letterboxes through the weserv proxy so wide / tall / square logos
   *  all render without cropping. */
  logo_url?: string;
  /** Hex with leading #. Falls back to workspace color_theme if absent. */
  brand_color?: string;
  /** Short brand tagline shown in the right column. Italic, accent color. */
  tagline?: string;
  socials?: SignatureSocial[];
};

type SocialMeta = {
  /** Simple Icons slug (https://simpleicons.org/?q=…). */
  slug: string;
  /** Brand color, no leading #. */
  color: string;
  /** Display label in plain text + editor. */
  label: string;
};

const SOCIAL_META: Record<SocialPlatform, SocialMeta> = {
  instagram: { slug: "instagram", color: "E4405F", label: "Instagram" },
  facebook:  { slug: "facebook",  color: "1877F2", label: "Facebook" },
  linkedin:  { slug: "linkedin",  color: "0A66C2", label: "LinkedIn" },
  twitter:   { slug: "x",         color: "000000", label: "X / Twitter" },
  youtube:   { slug: "youtube",   color: "FF0000", label: "YouTube" },
  tiktok:    { slug: "tiktok",    color: "000000", label: "TikTok" },
  threads:   { slug: "threads",   color: "000000", label: "Threads" },
  pinterest: { slug: "pinterest", color: "BD081C", label: "Pinterest" },
  // 'custom' falls back to a generic globe icon
  custom:    { slug: "googlechrome", color: "6B7280", label: "Link" },
};

export const SOCIAL_OPTIONS: Array<{
  value: SocialPlatform;
  label: string;
  color: string;
}> = (Object.keys(SOCIAL_META) as SocialPlatform[]).map((p) => ({
  value: p,
  label: SOCIAL_META[p].label,
  color: `#${SOCIAL_META[p].color}`,
}));

export function socialMeta(platform: SocialPlatform): SocialMeta {
  return SOCIAL_META[platform] ?? SOCIAL_META.custom;
}

/** True when signature_data is effectively empty (no content to render). */
export function isSignatureEmpty(data: SignatureData | null | undefined): boolean {
  if (!data) return true;
  const hasField =
    !!(data.name || data.title || data.company || data.email || data.phone ||
       data.whatsapp || data.website || data.logo_url);
  const hasSocial = (data.socials ?? []).some((s) => s.url?.trim());
  return !hasField && !hasSocial;
}

// HTML escape — defense against signature data with user-controlled strings.
function esc(s: string | undefined | null): string {
  if (s == null) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function digitsOnly(s: string): string {
  return s.replace(/[^0-9]/g, "");
}

/**
 * Miller: "6289611384767" → "+62 896-1138-4767". Numbers already typed with
 * spaces/dashes ("+62 251 831 9713") are kept as the owner wrote them.
 */
export function formatPhone(raw: string): string {
  const t = raw.trim();
  if (/[\s-]/.test(t)) return t;
  const d = digitsOnly(t);
  const local = d.startsWith("62") ? d.slice(2) : d.startsWith("0") ? d.slice(1) : null;
  if (!local || !local.startsWith("8") || local.length < 9) return t;
  return `+62 ${local.slice(0, 3)}-${local.slice(3, 7)}-${local.slice(7)}`;
}

function waUrl(whatsapp: string): string {
  return `https://wa.me/${digitsOnly(whatsapp)}`;
}

function websiteDisplay(url: string): string {
  return url
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/$/, "");
}

function normalizeWebsiteHref(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  return `https://${url}`;
}

/** Build a weserv proxy URL for a Simple Icons brand glyph. The `colorHex`
 *  is passed straight to Simple Icons (no leading #) — use `ffffff` for a
 *  white-on-color badge or any brand hex for a colored standalone glyph. */
function brandIconPng(slug: string, colorHex: string, size = 56): string {
  const inner = `cdn.simpleicons.org/${slug}/${colorHex}`;
  return `https://images.weserv.nl/?url=${encodeURIComponent(inner)}&w=${size}&h=${size}&fit=contain&output=png`;
}

/** Serve the workspace logo as-is from Supabase storage. We previously
 *  routed through weserv.nl for auto-trim + downscale, but that proxy is
 *  blocked by some ad-blockers / corporate firewalls / ISPs, breaking
 *  the live preview for affected users. The interactive crop modal
 *  already downsizes uploads to ≤800px and removes manual padding, so
 *  the proxy added nothing recipients couldn't get from Supabase
 *  directly. Direct URL = one less moving part + universally reachable.
 */
function proxyLogoUrl(rawUrl: string): string {
  return rawUrl;
}

const FONT_STACK = "Helvetica,Arial,'Helvetica Neue',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif";

/**
 * Render the structured signature into an email-safe HTML fragment.
 * Output is meant to be placed inside <body>; the renderer wraps the
 * whole thing in a single outer div so callers don't need extra spacing.
 */
export function renderSignatureHtml(
  data: SignatureData | null | undefined,
  opts: { fallbackBrandColor?: string } = {},
): string {
  if (isSignatureEmpty(data)) return "";
  const d = data as SignatureData;
  const brand = (d.brand_color || opts.fallbackBrandColor || "#f59e0b").replace("#", "");
  const linkReset = `color:inherit;text-decoration:none;`;

  // ---------------------------------------------------------------------------
  // LEFT COLUMN — Dominant logo (25%)
  // weserv letterboxes any aspect ratio into a 240px PNG; displayed at 110px
  // width so square / landscape / portrait logos all render without cropping.
  // border-right is the vertical divider; padding-right keeps it breathing.
  // ---------------------------------------------------------------------------
  // Left column widened to 30% so a 140px logo gets breathing room on
  // both sides. cell + img use valign="middle" so the logo vertically
  // centers against the right column's identity-row + contact-bar stack.
  // Explicit width="160" HTML attribute keeps Outlook + older mail clients
  // honoring the intended size even when their CSS pipeline ignores
  // width:100% on images. Max-height cap stops very tall logos (e.g. a
  // square logo) from dominating the row.
  const logoCell = d.logo_url
    ? `<td width="30%" align="center" valign="middle" style="width:30%;padding:12px 22px 12px 0;border-right:1px solid #cbd5e1;vertical-align:middle;">` +
        `<img src="${esc(proxyLogoUrl(d.logo_url))}" alt="${esc(d.company || d.name || "Logo")}" width="160" style="display:block;border:0;width:160px;max-width:100%;height:auto;max-height:160px;margin:0 auto;object-fit:contain;">` +
      `</td>`
    : `<td width="30%" valign="middle" style="width:30%;padding:12px 22px 12px 0;border-right:1px solid #cbd5e1;vertical-align:middle;">&nbsp;</td>`;

  // ---------------------------------------------------------------------------
  // RIGHT COLUMN — Top row: identity (left) + tagline & socials (right)
  // ---------------------------------------------------------------------------
  const nameLine = d.name
    ? `<div style="font-family:${FONT_STACK};font-weight:700;font-size:19px;line-height:1.2;color:#0a0a0a;letter-spacing:-0.02em;">${esc(d.name)}</div>`
    : "";

  const titleParts: string[] = [];
  if (d.title) titleParts.push(`<span style="color:#0a0a0a;font-weight:500;">${esc(d.title)}</span>`);
  if (d.company) titleParts.push(`<span style="color:#525252;">${esc(d.company)}</span>`);
  const titleLine = titleParts.length
    ? `<div style="font-family:${FONT_STACK};font-size:13px;line-height:1.4;margin-top:6px;color:#525252;">${titleParts.join(' <span style="color:#a3a3a3;">·</span> ')}</div>`
    : "";

  const identityCell =
    `<td align="left" valign="top" style="vertical-align:top;">` +
      nameLine +
      titleLine +
    `</td>`;

  // Socials → compact brand-colored icons, sized down to 20px so they sit
  // inline with the tagline rather than dominating the right column.
  const socialIcons = (d.socials ?? [])
    .filter((s) => s.url && s.url.trim())
    .map((s) => {
      const meta = socialMeta(s.platform);
      const href = esc(normalizeWebsiteHref(s.url));
      const iconPng = brandIconPng(meta.slug, "ffffff", 40);
      return (
        `<a href="${href}" style="display:inline-block;margin-left:6px;text-decoration:none;vertical-align:middle;" aria-label="${esc(meta.label)}">` +
          `<img src="${iconPng}" alt="${esc(meta.label)}" width="20" height="20" ` +
          `style="display:inline-block;border:0;border-radius:5px;background-color:#${meta.color};padding:4px;box-sizing:border-box;vertical-align:middle;">` +
        `</a>`
      );
    })
    .join("");

  const taglineInline = d.tagline?.trim()
    ? `<span style="font-family:${FONT_STACK};font-style:italic;font-size:12px;line-height:1.4;color:#525252;letter-spacing:-0.005em;display:inline-block;vertical-align:middle;margin-right:8px;white-space:nowrap;">&ldquo;${esc(d.tagline.trim())}&rdquo;</span>`
    : "";

  const socialCell =
    socialIcons || taglineInline
      ? `<td align="right" valign="middle" style="vertical-align:middle;text-align:right;white-space:nowrap;">` +
          taglineInline +
          socialIcons +
        `</td>`
      : `<td align="right" valign="middle" style="vertical-align:middle;">&nbsp;</td>`;

  // ---------------------------------------------------------------------------
  // RIGHT COLUMN — Bottom row: colored contact bar
  // Single TD with a horizontal table inside. Each contact item is its own
  // <td> so we can render real WhatsApp glyph as an inline <img>. Items use
  // align="center" inside their cells; white text inherits to unicode glyphs.
  // ---------------------------------------------------------------------------
  // white-space:nowrap on every cell keeps "+62 251 831 9713" etc. on a
  // single line — without it the cell wraps each space-separated chunk
  // into a new line when the parent container is narrower than ideal.
  const barLinkStyle = `color:#ffffff;text-decoration:none;font-family:${FONT_STACK};font-size:11.5px;line-height:1.4;white-space:nowrap;`;
  const barCellStyle = `padding:9px 10px;color:#ffffff;font-family:${FONT_STACK};font-size:11.5px;line-height:1.4;vertical-align:middle;white-space:nowrap;`;

  const barCells: string[] = [];
  if (d.email) {
    barCells.push(
      `<td align="center" valign="middle" style="${barCellStyle}">` +
        `<a href="mailto:${esc(d.email)}" style="${barLinkStyle}">` +
          `<span style="color:#ffffff;margin-right:4px;">✉</span>${esc(d.email)}` +
        `</a>` +
      `</td>`,
    );
  }
  if (d.phone) {
    barCells.push(
      `<td align="center" valign="middle" style="${barCellStyle}">` +
        `<a href="tel:${d.phone.trim().startsWith("0") ? digitsOnly(d.phone) : `+${digitsOnly(d.phone)}`}" style="${barLinkStyle}">` +
          `<span style="color:#ffffff;margin-right:4px;">☎</span>${esc(formatPhone(d.phone))}` +
        `</a>` +
      `</td>`,
    );
  }
  if (d.whatsapp) {
    barCells.push(
      `<td align="center" valign="middle" style="${barCellStyle}">` +
        `<a href="${esc(waUrl(d.whatsapp))}" style="${barLinkStyle}">` +
          `<img src="${brandIconPng("whatsapp", "ffffff", 36)}" alt="" width="11" height="11" style="display:inline-block;vertical-align:-1px;margin-right:5px;border:0;">` +
          `${esc(formatPhone(d.whatsapp))}` +
        `</a>` +
      `</td>`,
    );
  }
  if (d.website) {
    barCells.push(
      `<td align="center" valign="middle" style="${barCellStyle}">` +
        `<a href="${esc(normalizeWebsiteHref(d.website))}" style="${barLinkStyle}">` +
          `<span style="color:#ffffff;margin-right:4px;">◉</span>${esc(websiteDisplay(d.website))}` +
        `</a>` +
      `</td>`,
    );
  }

  const contactBar = barCells.length
    ? `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" bgcolor="#${brand}" style="width:100%;border-collapse:separate;background-color:#${brand};border-radius:8px;">` +
        `<tr>${barCells.join("")}</tr>` +
      `</table>`
    : "";

  // ---------------------------------------------------------------------------
  // ASSEMBLE the right column (top row + spacer + bottom contact bar)
  // ---------------------------------------------------------------------------
  const rightColumnInner =
    `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="width:100%;border-collapse:collapse;">` +
      // Top row: identity + socials/tagline split
      `<tr><td>` +
        `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="width:100%;border-collapse:collapse;">` +
          `<tr>${identityCell}${socialCell}</tr>` +
        `</table>` +
      `</td></tr>` +
      // Spacer between identity and contact bar
      (contactBar ? `<tr><td style="height:16px;line-height:16px;font-size:0;">&nbsp;</td></tr>` : "") +
      // Bottom row: colored contact bar
      (contactBar ? `<tr><td>${contactBar}</td></tr>` : "") +
    `</table>`;

  // ---------------------------------------------------------------------------
  // MASTER TABLE — 100% width up to 700px max. Two columns: logo + content.
  // ---------------------------------------------------------------------------
  return [
    `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="width:100%;min-width:550px;max-width:700px;border-collapse:collapse;background-color:#ffffff;font-family:${FONT_STACK};color:#0a0a0a;margin-top:24px;">`,
      `<tr>`,
        logoCell,
        `<td width="70%" valign="middle" style="width:70%;padding:0 0 0 22px;vertical-align:middle;">`,
          rightColumnInner,
        `</td>`,
      `</tr>`,
    `</table>`,
    // Reset any cascading link styles below the signature.
    `<div style="display:none;color:transparent;font-size:0;line-height:0;max-height:0;overflow:hidden;">${linkReset}</div>`,
  ].join("");
}

/**
 * Lightweight HTML signature for COLD mode. Clean, text-first, deliverability-
 * safe: NO logo image, NO colored contact-bar table — just a tidy block with a
 * thin brand accent bar, bold name, and contact/social links rendered as clean
 * anchor TEXT ("Website" / "WhatsApp" / "Instagram") instead of raw URLs. This
 * is what makes a cold email's footer look polished without screaming "bulk
 * marketing" the way the full branded card does.
 */
export function renderSignatureLightHtml(
  data: SignatureData | null | undefined,
  opts: { fallbackBrandColor?: string } = {},
): string {
  if (isSignatureEmpty(data)) return "";
  const d = data as SignatureData;
  const brand = d.brand_color || opts.fallbackBrandColor || "#f59e0b";
  const sep = ` <span style="color:#d1d5db;">·</span> `;
  const linkStyle = "color:#374151;text-decoration:underline;";
  const a = (href: string, text: string) =>
    `<a href="${esc(href)}" style="${linkStyle}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`;

  const lines: string[] = [];
  if (d.name) {
    lines.push(
      `<div style="font-weight:700;font-size:15px;color:#111827;letter-spacing:-0.01em;">${esc(d.name)}</div>`,
    );
  }
  const titleParts: string[] = [];
  if (d.title) titleParts.push(esc(d.title));
  if (d.company) titleParts.push(esc(d.company));
  if (titleParts.length) {
    lines.push(
      `<div style="color:#6b7280;margin-top:1px;">${titleParts.join(sep)}</div>`,
    );
  }
  if (d.tagline?.trim()) {
    lines.push(
      `<div style="font-style:italic;color:#9ca3af;font-size:12px;margin-top:3px;">&ldquo;${esc(d.tagline.trim())}&rdquo;</div>`,
    );
  }

  const contact: string[] = [];
  if (d.email) contact.push(a(`mailto:${d.email}`, d.email));
  if (d.phone) contact.push(`<span style="color:#6b7280;">${esc(formatPhone(d.phone))}</span>`);
  // Fitts/Jakob: show the WA number itself (prospects copy it into WhatsApp), linked to wa.me.
  if (d.whatsapp) contact.push(`WA ${a(waUrl(d.whatsapp), formatPhone(d.whatsapp))}`);
  if (contact.length) {
    lines.push(`<div style="margin-top:8px;">${contact.join(sep)}</div>`);
  }

  const links: string[] = [];
  if (d.website) links.push(a(normalizeWebsiteHref(d.website), websiteDisplay(d.website)));
  for (const s of d.socials ?? []) {
    if (!s.url?.trim()) continue;
    links.push(a(normalizeWebsiteHref(s.url), socialMeta(s.platform).label));
  }
  if (links.length) {
    lines.push(`<div style="margin-top:2px;">${links.join(sep)}</div>`);
  }

  return (
    `<div style="margin-top:24px;border-left:3px solid ${esc(brand)};padding-left:14px;` +
    `font-family:${FONT_STACK};font-size:13px;line-height:1.55;color:#4b5563;">` +
    lines.join("") +
    `</div>`
  );
}

/**
 * Plain text version of the signature. Derived from the same structured data
 * so HTML + plain stay in sync. The "-- " (RFC 3676) separator is *not*
 * included here — email-sender.ts adds it once before appending.
 */
export function renderSignaturePlain(
  data: SignatureData | null | undefined,
): string {
  if (isSignatureEmpty(data)) return "";
  const d = data as SignatureData;
  const lines: string[] = [];
  if (d.name) lines.push(d.name);
  const titleParts: string[] = [];
  if (d.title) titleParts.push(d.title);
  if (d.company) titleParts.push(d.company);
  if (titleParts.length) lines.push(titleParts.join(" — "));
  if (d.email) lines.push(d.email);
  if (d.phone) lines.push(formatPhone(d.phone));
  if (d.whatsapp) lines.push(`WhatsApp: ${formatPhone(d.whatsapp)} (${waUrl(d.whatsapp)})`);
  if (d.website) lines.push(normalizeWebsiteHref(d.website));
  for (const s of d.socials ?? []) {
    if (!s.url?.trim()) continue;
    const meta = socialMeta(s.platform);
    const label = s.label?.trim();
    lines.push(label ? `${meta.label} (${label}): ${s.url}` : `${meta.label}: ${s.url}`);
  }
  return lines.join("\n");
}
