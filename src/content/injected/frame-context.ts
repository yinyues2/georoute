/**
 * Frame-context classification for the MAIN-world injected script.
 *
 * Upstream skipped iframe patching, DOM-insertion wrapping, and Worker
 * interception inside *any* cross-origin frame (`window.top.location.origin`
 * throws SecurityError) to avoid interfering with third-party anti-bot widgets
 * such as Cloudflare Turnstile (`challenges.cloudflare.com`) or Stripe
 * (`js.stripe.com`).
 *
 * However, treating every cross-origin frame identically breaks first-party
 * same-site sibling subdomains (e.g. `who.1ms.dog` embedded inside
 * `check.1ms.dog`, or `accounts.example.com` inside `app.example.com`):
 * `navigator.languages` and `Date`/`Intl` ARE patched in that frame, while
 * its child `<iframe>`s and Blob `Worker`s were left unpatched — producing a
 * direct top-vs-iframe and page-vs-worker mismatch.
 *
 * We narrow the skip strictly to TRUE third-party (cross-site) frames while
 * keeping full iframe/DOM/Worker parity for same-origin and same-site sibling
 * subdomain frames.
 */

const TWO_PART_ETLDS = new Set([
  "co.uk",
  "co.jp",
  "co.nz",
  "co.za",
  "co.in",
  "co.kr",
  "com.au",
  "com.br",
  "com.mx",
  "com.ar",
  "com.sg",
  "com.hk",
  "com.cn",
  "com.tw",
  "org.uk",
  "net.au",
  "gov.uk",
  "ac.uk",
  "me.uk",
]);

/** Extract the registrable domain (eTLD+1) from an http(s) URL or origin. */
export function registrableDomainFromUrl(rawUrl: string): string | null {
  if (!rawUrl || rawUrl === "null") return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host.includes(":") || /^\d+(?:\.\d+){3}$/.test(host)) return null;
  const parts = host.split(".");
  if (parts.length < 2) return null;
  if (parts.length >= 3) {
    const tail2 = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (TWO_PART_ETLDS.has(tail2)) {
      return `${parts[parts.length - 3]}.${tail2}`;
    }
  }
  return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
}

export interface FrameContextEnv {
  isTop: boolean;
  canAccessTopOrigin: boolean;
  isDirectChildOfTop: boolean;
  href: string;
  ancestorOrigins?: readonly string[] | null;
  referrer?: string;
}

/** Pure classifier exported for unit testing. */
export function classifyThirdPartyFrame(env: FrameContextEnv): boolean {
  if (env.isTop || env.canAccessTopOrigin) return false;

  const selfSite = registrableDomainFromUrl(env.href);
  if (!selfSite) return true;

  // Chromium & Safari expose `location.ancestorOrigins` (nearest -> top).
  // Require EVERY ancestor in the chain to share the same registrable site so
  // an A -> third-party B -> A sandwich stays classified as third-party.
  if (env.ancestorOrigins && env.ancestorOrigins.length > 0) {
    for (const origin of env.ancestorOrigins) {
      if (registrableDomainFromUrl(origin) !== selfSite) {
        return true;
      }
    }
    return false;
  }

  // Firefox fallback (no `location.ancestorOrigins`): when this frame is a
  // direct child of `window.top` and `document.referrer` carries the parent's
  // origin, verify same-site match.
  if (env.isDirectChildOfTop && env.referrer) {
    return registrableDomainFromUrl(env.referrer) !== selfSite;
  }

  return true;
}

/** Detect whether the current window is a third-party (cross-site) embedded iframe. */
export function isThirdPartyCrossSiteFrame(): boolean {
  if (typeof window === "undefined") return false;
  const isTop = window === window.top;
  if (isTop) return false;

  let canAccessTopOrigin = false;
  try {
    void window.top?.location.origin;
    canAccessTopOrigin = true;
  } catch {
    canAccessTopOrigin = false;
  }
  if (canAccessTopOrigin) return false;

  let ancestorOrigins: string[] | null = null;
  try {
    const raw = (window.location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins;
    if (raw && typeof raw.length === "number" && raw.length > 0) {
      ancestorOrigins = Array.from(raw);
    }
  } catch {
    ancestorOrigins = null;
  }

  let referrer = "";
  try {
    referrer = typeof document !== "undefined" ? document.referrer || "" : "";
  } catch {
    referrer = "";
  }

  return classifyThirdPartyFrame({
    isTop: false,
    canAccessTopOrigin: false,
    isDirectChildOfTop: window.parent === window.top,
    href: window.location.href,
    ancestorOrigins,
    referrer,
  });
}
