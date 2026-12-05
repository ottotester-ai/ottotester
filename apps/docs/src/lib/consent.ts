/**
 * Cookie-consent record + Google Consent Mode helpers for the docs site.
 * Client-safe by construction — NO `process.env`, so it bundles into
 * the browser script cleanly.
 *
 * These constants are the single source of truth for the consent record on this
 * site. The early Consent Mode default script lives in the Starlight `head`
 * array in `astro.config.mjs` (which can't import a module), so it inlines the
 * key + version from here; the banner script imports the helpers. Key and
 * version are defined once so they can't drift within the site.
 *
 * This is a deliberate near-identical mirror of the company website's
 * consent helpers. The two public sites are separate Astro
 * projects with no shared package (GA itself is already duplicated across them
 * for the same reason), so the logic is duplicated rather than shared — keep the
 * two in sync by hand. The only expected divergence is the banner's styling
 * (Starlight tokens here vs the marketing palette there).
 */

declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
  }
}

/** localStorage key holding the visitor's consent record. */
export const CONSENT_KEY = 'ottotester_cookie_consent';

/**
 * Bump when the analytics disclosure changes materially. A stored record whose
 * `version` doesn't match is treated as undecided — so BOTH a prior Accept and
 * a prior Reject are invalidated and consent is re-collected.
 */
export const CONSENT_VERSION = 1;

export type ConsentChoice = 'granted' | 'denied';

export interface ConsentRecord {
  analytics: ConsentChoice;
  version: number;
  ts: number;
}

/**
 * The stored consent choice, or `null` when the visitor is undecided — no
 * record, a stale version, malformed JSON, or `localStorage` unavailable.
 * Never throws; undecided means "show the bar, stay denied".
 */
export function readConsent(): ConsentRecord | null {
  try {
    const raw = localStorage.getItem(CONSENT_KEY);
    if (!raw) return null;
    const rec = JSON.parse(raw) as ConsentRecord;
    if (rec.version !== CONSENT_VERSION) return null;
    if (rec.analytics !== 'granted' && rec.analytics !== 'denied') return null;
    return rec;
  } catch {
    return null;
  }
}

/** Persist the visitor's choice. Best-effort; a storage failure is swallowed. */
export function writeConsent(analytics: ConsentChoice): void {
  try {
    const rec: ConsentRecord = { analytics, version: CONSENT_VERSION, ts: Date.now() };
    localStorage.setItem(CONSENT_KEY, JSON.stringify(rec));
  } catch {
    /* storage unavailable — nothing to persist */
  }
}

/**
 * Remove Google Analytics cookies so a downgrade to "reject" actually takes
 * effect. Matches by the `_ga*` / `_gid` prefix (not a fixed list) and clears
 * on the exact host, dot-host, and parent domain, so it keeps working if Google
 * renames a cookie — acceptance is behavioral (no GA cookie remains).
 */
export function clearGaCookies(): void {
  try {
    const host = location.hostname;
    const parts = host.split('.');
    const domains = new Set<string>([host, `.${host}`]);
    if (parts.length > 2) {
      const parent = parts.slice(-2).join('.');
      domains.add(parent);
      domains.add(`.${parent}`);
    }
    const names = document.cookie
      .split(';')
      .map((c) => c.split('=')[0].trim())
      .filter((n) => n === '_gid' || n.startsWith('_ga'));
    const past = 'Thu, 01 Jan 1970 00:00:00 GMT';
    for (const name of names) {
      document.cookie = `${name}=; path=/; expires=${past}`;
      for (const domain of domains) {
        document.cookie = `${name}=; path=/; domain=${domain}; expires=${past}`;
      }
    }
  } catch {
    /* best effort */
  }
}
