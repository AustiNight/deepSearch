// Google Places 30-day rule (owner decision 2026-12-11).
// Saved reports keep each business's name and Google place ID. Every other Places field (phone,
// hours, rating, review count, website, address, type, status, Maps link) that was fetched more
// than 30 days ago is removed: from the Places record set behind the report and from the report's
// text (the Business Table cells and any exact copy of those values). The report then shows
// "Details expired — refresh" for that business, and one Place Details call refreshes it.
//
// Reports live only in this browser (IndexedDB; the Worker stores no reports), so the rule runs
// when saved reports are listed or opened, before anything is shown. A server-side scheduled
// cleanup cannot reach browser storage.
import type { FinalReport } from '../types';

export const PLACES_CONTENT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const PLACES_DATASET_ID = 'google-places';
export const PLACES_EXPIRED_TEXT = 'Details expired — refresh';

export type PlacesField = 'address' | 'phone' | 'hours' | 'rating' | 'website' | 'status' | 'type';
const FIELDS: PlacesField[] = ['address', 'phone', 'hours', 'rating', 'website', 'status', 'type'];

export type PlaceRow = {
  placeId: string;
  name?: string;
  type?: string;
  address?: string;
  phone?: string;
  hours?: string;
  rating?: number;
  ratingCount?: number;
  website?: string;
  status?: string;
  googleMapsUri?: string;
  /** When Google returned these details (ISO time). */
  fetchedAt?: string;
  /** Set once the details were removed under the 30-day rule. */
  detailsExpired?: boolean;
  detailsExpiredAt?: string;
};

/** One Places API (New) place, as Text Search or Place Details returns it, to a report row. */
export const placeRowFromApi = (p: any, fetchedAt: string): PlaceRow => ({
  placeId: p?.id,
  name: p?.displayName?.text,
  type: p?.primaryTypeDisplayName?.text,
  address: p?.formattedAddress,
  phone: p?.nationalPhoneNumber,
  hours: (p?.regularOpeningHours?.weekdayDescriptions || []).join('; '),
  rating: p?.rating,
  ratingCount: p?.userRatingCount,
  website: p?.websiteUri,
  status: p?.businessStatus,
  googleMapsUri: p?.googleMapsUri,
  fetchedAt
});

/** A Google Maps link built from the place ID alone (place IDs may be kept indefinitely). */
export const placeIdMapsUrl = (placeId: string) => `https://www.google.com/maps/place/?q=place_id:${placeId}`;

type MarkerField = PlacesField | 'review count';
const marker = (field: MarkerField) => `[${field}: ${PLACES_EXPIRED_TEXT}]`;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normName = (s: string) => s.toLowerCase().replace(/[’'`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const digits = (s: string) => s.replace(/\D/g, '');

const rowTime = (row: Record<string, unknown>, attachment: { datasetUpdatedAt?: string }, report: FinalReport) => {
  for (const value of [row.fetchedAt, attachment.datasetUpdatedAt]) {
    const t = typeof value === 'string' ? Date.parse(value) : NaN;
    if (Number.isFinite(t)) return t;
  }
  return report.completedAt || 0;
};

/** The removed values of one business, used to find copies of them in the report text. */
type Expired = { placeId: string; name: string; old: PlaceRow };

const hasPlacesContent = (row: Record<string, unknown>) =>
  Object.keys(row).some((k) => !['placeId', 'name', 'detailsExpired', 'detailsExpiredAt'].includes(k) && row[k] !== undefined && row[k] !== '');

const websiteVariants = (website?: string) => {
  if (!website) return [];
  const bare = website.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return Array.from(new Set([website, website.replace(/\/+$/, ''), bare, bare.replace(/^www\./i, '')]))
    .filter((v) => v.length >= 6)
    .sort((a, b) => b.length - a.length);
};

const addressVariants = (address?: string) => {
  if (!address) return [];
  return Array.from(new Set([address, address.replace(/,\s*(USA|United States)$/i, '')])).filter((v) => v.length >= 8);
};

const hoursParts = (hours?: string) => {
  if (!hours) return [];
  const parts = hours.split(/;\s*/).map((h) => h.trim()).filter((h) => h.length >= 8);
  return [hours, ...parts].filter(Boolean).sort((a, b) => b.length - a.length);
};

// phone-like runs of digits with the usual separators
const PHONE_RE = /(?<![\d\w])(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
// time ranges as writers summarise hours: "8 AM–6 PM", "8:00am - 5:30pm", "Mon–Fri 8–6"
const TIME_RANGE_RE = /((Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\.?\s*([–-]\s*(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\.?)?:?\s*)?\d{1,2}(:\d{2})?\s*(AM|PM|am|pm|a\.m\.|p\.m\.)?\s*[–-]\s*\d{1,2}(:\d{2})?\s*(AM|PM|am|pm|a\.m\.|p\.m\.)/g;

/** Values that are specific enough to remove wherever they appear in the report. */
const scrubExact = (text: string, e: Expired) => {
  let out = text;
  if (e.old.googleMapsUri) out = out.split(e.old.googleMapsUri).join(placeIdMapsUrl(e.placeId));
  for (const h of hoursParts(e.old.hours)) out = out.split(h).join(marker('hours'));
  for (const a of addressVariants(e.old.address)) out = out.split(a).join(marker('address'));
  const phoneDigits = e.old.phone ? digits(e.old.phone).slice(-10) : '';
  if (phoneDigits.length === 10) {
    out = out.replace(PHONE_RE, (m) => (digits(m).slice(-10) === phoneDigits ? marker('phone') : m));
  }
  return out;
};

/** A line (sentence, bullet) that names the business or carries one of its exact values. */
const lineIsAbout = (line: string, e: Expired) => {
  const n = normName(e.name);
  return Boolean(n) && normName(line).includes(n);
};

/** In a line about the business: rating, review count, website and summarised hours too. */
const scrubLine = (line: string, e: Expired) => {
  let out = line;
  for (const w of websiteVariants(e.old.website)) out = out.split(w).join(marker('website'));
  if (e.old.rating !== undefined && e.old.rating !== null) {
    const r = escapeRe(String(e.old.rating));
    out = out.replace(new RegExp(`(rat(?:ed|ing)[^0-9|]{0,15})?\\b${r}(?![\\d.]\\d)(\\s*(\\/\\s*5|★|stars?|out of 5))?`, 'gi'), (m, before, after) =>
      before || after ? `${before || ''}${marker('rating')}` : m);
  }
  if (e.old.rating !== undefined && e.old.rating !== null) {
    // "4.7 (312 reviews)"
    out = out.replace(new RegExp(`\\b${escapeRe(String(e.old.rating))}(?=\\s*\\(\\s*[\\d,]+\\s*(Google\\s+)?(reviews?|ratings?))`, 'gi'), marker('rating'));
  }
  if (e.old.ratingCount !== undefined && e.old.ratingCount !== null) {
    const c = String(e.old.ratingCount);
    const withComma = Number(e.old.ratingCount).toLocaleString('en-US');
    out = out.replace(new RegExp(`\\b(${escapeRe(withComma)}|${escapeRe(c)})\\s*(Google\\s+)?(reviews?|ratings?)`, 'gi'), (m, _n, google, word) => `${marker('review count')} ${google || ''}${word}`);
  }
  if (e.old.hours) out = out.replace(TIME_RANGE_RE, marker('hours'));
  return out;
};

const COLUMN_FIELDS: Array<[RegExp, PlacesField]> = [
  [/address|location/i, 'address'],
  [/phone|tel/i, 'phone'],
  [/hours|open/i, 'hours'],
  [/rating|reviews?|stars/i, 'rating'],
  [/website|web site|url|site/i, 'website'],
  [/status/i, 'status'],
  [/^type$|category/i, 'type']
];
const columnField = (header: string): PlacesField | null => {
  for (const [re, field] of COLUMN_FIELDS) if (re.test(header)) return field;
  return null;
};

const splitRow = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
const isDivider = (line: string) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
const joinRow = (cells: string[]) => `|${cells.join('|')}|`;

/**
 * Remove the expired businesses' details from Markdown text: Business Table cells by column,
 * exact copies of phone, address, hours and Maps link anywhere, and rating, reviews, website and
 * hours in any line that names the business.
 */
export const scrubPlacesText = (text: string, expired: Expired[]): string => {
  if (!text || expired.length === 0) return text;
  const lines = text.split('\n');
  let header: Array<PlacesField | null> | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    const next = lines[i + 1] || '';
    if (line.includes('|') && isDivider(next)) {
      header = splitRow(line).map((h) => columnField(h.trim()));
      i += 1;
      continue;
    }
    if (header && line.includes('|')) {
      const cells = splitRow(line);
      const about = expired.filter((e) => lineIsAbout(line, e) || scrubExact(line, e) !== line);
      if (about.length > 0) {
        lines[i] = joinRow(cells.map((cell, idx) => (header![idx] ? ` ${PLACES_EXPIRED_TEXT} ` : cell)));
        line = lines[i];
        for (const e of expired) lines[i] = scrubExact(lines[i], e);
        continue;
      }
    } else if (!line.includes('|')) {
      header = null;
    }
    for (const e of expired) {
      line = scrubExact(line, e);
      if (lineIsAbout(line, e)) line = scrubLine(line, e);
    }
    lines[i] = line;
  }
  return lines.join('\n');
};

/**
 * Apply the 30-day rule. Rows whose details are older than 30 days keep only placeId and name
 * (marked detailsExpired); copies of their details in the report text are removed too.
 */
export const expirePlacesContent = (report: FinalReport, now = Date.now()): { report: FinalReport; changed: boolean; expired: number } => {
  if (!Array.isArray(report.attachments)) return { report, changed: false, expired: 0 };
  const expired: Expired[] = [];
  const nowIso = new Date(now).toISOString();
  const attachments = report.attachments.map((attachment) => {
    if (attachment.datasetId !== PLACES_DATASET_ID) return attachment;
    let touched = false;
    const rows = attachment.rows.map((row) => {
      if (!hasPlacesContent(row)) return row;
      if (now - rowTime(row, attachment, report) <= PLACES_CONTENT_MAX_AGE_MS) return row;
      touched = true;
      const old = row as unknown as PlaceRow;
      expired.push({ placeId: String(old.placeId || ''), name: String(old.name || ''), old });
      return { placeId: old.placeId, name: old.name, detailsExpired: true, detailsExpiredAt: nowIso };
    });
    return touched ? { ...attachment, rows } : attachment;
  });
  if (expired.length === 0) return { report, changed: false, expired: 0 };
  const scrub = (text?: string) => (typeof text === 'string' ? scrubPlacesText(text, expired) : text);
  const sections = Array.isArray(report.sections)
    ? report.sections.map((s) => ({
        ...s,
        content: scrub(s.content) as string,
        sources: Array.isArray(s.sources) ? s.sources.map((src) => scrub(src) as string) : s.sources
      }))
    : report.sections;
  const provenance = report.provenance
    ? { ...report.provenance, methodAudit: scrub(report.provenance.methodAudit) as string }
    : report.provenance;
  return {
    report: { ...report, summary: scrub(report.summary) as string, sections, provenance, attachments },
    changed: true,
    expired: expired.length
  };
};

const fieldValue = (row: PlaceRow, field: PlacesField): string => {
  switch (field) {
    case 'rating':
      return row.rating !== undefined && row.rating !== null ? `${row.rating} (${row.ratingCount ?? 0} reviews)` : 'not listed';
    default:
      return String((row as any)[field] || 'not listed');
  }
};

/** Put freshly fetched details back: the record set row, and the markers in this business's lines. */
export const applyPlaceRefresh = (report: FinalReport, placeId: string, fresh: PlaceRow): FinalReport => {
  let name = '';
  const attachments = (report.attachments || []).map((attachment) => {
    if (attachment.datasetId !== PLACES_DATASET_ID) return attachment;
    if (!attachment.rows.some((r) => r.placeId === placeId)) return attachment;
    return {
      ...attachment,
      rows: attachment.rows.map((r) => {
        if (r.placeId !== placeId) return r;
        name = String(r.name || '');
        return { ...fresh, placeId, name: fresh.name || (r.name as string) };
      })
    };
  });
  const names = Array.from(new Set([name, fresh.name || ''].map(normName).filter(Boolean)));
  const restore = (text?: string) => {
    if (typeof text !== 'string' || names.length === 0) return text;
    const lines = text.split('\n');
    let header: Array<PlacesField | null> | null = null;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.includes('|') && isDivider(lines[i + 1] || '')) {
        header = splitRow(line).map((h) => columnField(h.trim()));
        i += 1;
        continue;
      }
      if (!line.includes('|')) header = null;
      if (!names.some((n) => normName(line).includes(n))) continue;
      let out = line;
      if (header && line.includes('|')) {
        out = joinRow(splitRow(line).map((cell, idx) =>
          header![idx] && cell.trim() === PLACES_EXPIRED_TEXT ? ` ${fieldValue(fresh, header![idx]!)} ` : cell));
      }
      for (const field of FIELDS) {
        out = out.split(marker(field)).join(field === 'rating' ? String(fresh.rating ?? 'not listed') : fieldValue(fresh, field));
      }
      out = out.split(marker('review count')).join(String(fresh.ratingCount ?? 0));
      lines[i] = out;
    }
    return lines.join('\n');
  };
  const sections = Array.isArray(report.sections)
    ? report.sections.map((s) => ({ ...s, content: restore(s.content) as string }))
    : report.sections;
  return { ...report, summary: restore(report.summary) as string, sections, attachments };
};

/** The businesses of a report's Places record sets, for the "Google Places businesses" panel. */
export const placesInReport = (report: FinalReport): PlaceRow[] =>
  (report.attachments || [])
    .filter((a) => a.datasetId === PLACES_DATASET_ID)
    .flatMap((a) => a.rows as unknown as PlaceRow[])
    .filter((r) => r && r.placeId);
