import { describe, expect, test } from "vitest";
import {
  classifyThirdPartyFrame,
  registrableDomainFromUrl,
} from "@/content/injected/frame-context";

describe("frame-context third-party cross-site frame classification", () => {
  test("registrableDomainFromUrl handles standard domains, two-part eTLDs, and non-registrable hosts", () => {
    expect(registrableDomainFromUrl("https://who.1ms.dog/zh-tw/?embed=checkup")).toBe("1ms.dog");
    expect(registrableDomainFromUrl("https://check.1ms.dog")).toBe("1ms.dog");
    expect(registrableDomainFromUrl("https://api.shop.co.uk/test")).toBe("shop.co.uk");
    expect(registrableDomainFromUrl("https://challenges.cloudflare.com/turnstile")).toBe(
      "cloudflare.com"
    );
    expect(registrableDomainFromUrl("http://127.0.0.1:8080/")).toBeNull();
    expect(registrableDomainFromUrl("http://localhost:3000/")).toBeNull();
    expect(registrableDomainFromUrl("null")).toBeNull();
  });

  test("top-level page and same-origin iframes are never third-party", () => {
    expect(
      classifyThirdPartyFrame({
        isTop: true,
        canAccessTopOrigin: true,
        isDirectChildOfTop: false,
        href: "https://who.1ms.dog/",
      })
    ).toBe(false);

    expect(
      classifyThirdPartyFrame({
        isTop: false,
        canAccessTopOrigin: true,
        isDirectChildOfTop: true,
        href: "about:blank",
      })
    ).toBe(false);
  });

  test("same-site sibling subdomain iframe (who.1ms.dog inside check.1ms.dog) gets full patching", () => {
    expect(
      classifyThirdPartyFrame({
        isTop: false,
        canAccessTopOrigin: false,
        isDirectChildOfTop: true,
        href: "https://who.1ms.dog/zh-tw/?embed=checkup",
        ancestorOrigins: ["https://check.1ms.dog"],
      })
    ).toBe(false);

    // Firefox fallback via document.referrer when ancestorOrigins is unavailable
    expect(
      classifyThirdPartyFrame({
        isTop: false,
        canAccessTopOrigin: false,
        isDirectChildOfTop: true,
        href: "https://who.1ms.dog/zh-tw/?embed=checkup",
        ancestorOrigins: null,
        referrer: "https://check.1ms.dog/",
      })
    ).toBe(false);
  });

  test("third-party widgets (Cloudflare Turnstile, Stripe) remain classified as third-party", () => {
    expect(
      classifyThirdPartyFrame({
        isTop: false,
        canAccessTopOrigin: false,
        isDirectChildOfTop: true,
        href: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/",
        ancestorOrigins: ["https://example.com"],
      })
    ).toBe(true);

    // A -> third-party B -> A sandwich must stay classified as third-party
    expect(
      classifyThirdPartyFrame({
        isTop: false,
        canAccessTopOrigin: false,
        isDirectChildOfTop: false,
        href: "https://sub.example.com/",
        ancestorOrigins: ["https://thirdparty.org", "https://example.com"],
      })
    ).toBe(true);

    // Sandbox opaque origin stays third-party
    expect(
      classifyThirdPartyFrame({
        isTop: false,
        canAccessTopOrigin: false,
        isDirectChildOfTop: true,
        href: "https://who.1ms.dog/",
        ancestorOrigins: ["null"],
      })
    ).toBe(true);
  });
});
