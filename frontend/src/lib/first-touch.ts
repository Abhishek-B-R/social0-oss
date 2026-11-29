/**
 * First-touch attribution: the UTM tags, referrer and landing page of the
 * visitor's first page view, kept in localStorage until onboarding step 1
 * sends it with the "how did you hear about us?" answer (written once).
 */
const KEY = "s0_first_touch";
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "ref"] as const;

export type FirstTouch = Record<string, string>;

export function captureFirstTouch(): void {
  try {
    if (localStorage.getItem(KEY)) return;
    const params = new URLSearchParams(location.search);
    const touch: FirstTouch = {};
    for (const k of UTM_KEYS) {
      const v = params.get(k);
      if (v) touch[k] = v.slice(0, 300);
    }
    if (document.referrer) {
      const ref = new URL(document.referrer);
      // Our own pages (social0.app, dev, docs) are not a source.
      if (!ref.hostname.endsWith("social0.app")) touch.referrer = ref.hostname;
    }
    touch.landing = location.pathname.slice(0, 300);
    touch.at = new Date().toISOString();
    localStorage.setItem(KEY, JSON.stringify(touch));
  } catch {
    // Storage blocked or a malformed referrer: attribution is best effort.
  }
}

export function readFirstTouch(): FirstTouch | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as FirstTouch) : null;
  } catch {
    return null;
  }
}
