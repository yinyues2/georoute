import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_PROXY_ROUTING_SETTINGS,
  DEFAULT_SETTINGS,
  type Settings,
} from "@/shared/types/settings";
import {
  _resetProxyRoutingStateForTest,
  buildTabRoutingInsight,
  getProxyRoutingStatus,
  handleConnectionsFrame,
  pollProxyTopologyIfStale,
  probeProxyNode,
  setProxyRoutingChangeHandler,
  syncProxyRouting,
} from "@/background/proxy-routing";
import { buildPagePayload } from "@/background/page-payload";
import { buildFullEngineOverridesForTab } from "@/background/debugger-spoof";
import { planAcceptLanguageRules, resolveAcceptLanguageFor } from "@/background/accept-language";
import {
  holdTab,
  revertAndDetachTab,
  TabSessionTracker,
  type DebuggerLike,
} from "@/background/debugger-sessions";

function makeProxySettings(overrides: Partial<Settings> = {}): Settings {
  return {
    ...DEFAULT_SETTINGS,
    enabled: true,
    webrtcProtection: true,
    debuggerModeEnabled: true,
    localeSpoofing: { mode: "match" },
    proxyRouting: {
      ...DEFAULT_PROXY_ROUTING_SETTINGS,
      enabled: true,
      controllerUrl: "http://127.0.0.1:9097",
      secret: "test-secret",
      bridgeUrl: "http://127.0.0.1:19098",
      bridgeToken: "",
      bypassDirect: true,
      bypassWebrtcOnDirect: true,
      filterSpeechVoices: true,
      geoipProvider: "ipinfo",
      nodeOverrides: {},
    },
    ...overrides,
  };
}

function mockMihomoFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/version")) {
        return Promise.resolve(
          new Response(JSON.stringify({ version: "v1.19.33", meta: true }), { status: 200 })
        );
      }
      if (url.endsWith("/configs")) {
        return Promise.resolve(new Response(JSON.stringify({ mode: "rule" }), { status: 200 }));
      }
      if (url.endsWith("/proxies")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              proxies: {
                AI: { name: "AI", type: "Selector", now: "Japan" },
                Google: { name: "Google", type: "Selector", now: "United States" },
                Final: { name: "Final", type: "Selector", now: "Hong Kong" },
                Japan: { name: "Japan", type: "Selector", now: "🇯🇵 沪日IEPL-01" },
                "United States": { name: "United States", type: "Selector", now: "🇺🇸 洛杉矶-01" },
                "Hong Kong": { name: "Hong Kong", type: "Selector", now: "🇭🇰 香港专线-01" },
              },
            }),
            { status: 200 }
          )
        );
      }
      if (url.endsWith("/rules")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              rules: [
                { type: "RuleSet", payload: "GeositeCN", proxy: "DIRECT" },
                { type: "RuleSet", payload: "AI", proxy: "AI" },
                { type: "RuleSet", payload: "Google", proxy: "Google" },
                { type: "Match", payload: "", proxy: "Final" },
              ],
            }),
            { status: 200 }
          )
        );
      }
      if (url.endsWith("/health")) {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, ruleSetCount: 2, probeReady: true }), {
            status: 200,
          })
        );
      }
      if (url.endsWith("/rulesets")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ruleSets: [
                {
                  name: "GeositeCN",
                  behavior: "domain",
                  exactDomains: [],
                  suffixDomains: ["bilibili.com"],
                  keywords: [],
                  ruleCount: 1,
                },
                {
                  name: "AI",
                  behavior: "classical",
                  exactDomains: [],
                  suffixDomains: ["chatgpt.com"],
                  keywords: [],
                  ruleCount: 1,
                },
                {
                  name: "Google",
                  behavior: "classical",
                  exactDomains: [],
                  suffixDomains: ["google.com"],
                  keywords: [],
                  ruleCount: 1,
                },
              ],
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    })
  );
}

beforeEach(() => {
  _resetProxyRoutingStateForTest();
  mockMihomoFetch();
});

afterEach(() => {
  _resetProxyRoutingStateForTest();
  vi.unstubAllGlobals();
});

describe("split-tunnel proxy routing end-to-end integration", () => {
  test("each tab gets a different location, timezone, locale, Accept-Language, and engine CDP override based on Clash rules", async () => {
    const settings = makeProxySettings();
    const status = await syncProxyRouting(settings, {
      triggerProbes: false,
      notifyOnChange: false,
    });
    expect(status.connected).toBe(true);
    expect(status.bridgeConnected).toBe(true);
    expect(status.bridgeRuleSetCount).toBe(3);

    // 1. chatgpt.com -> AI -> Japan (Asia/Tokyo, ja-JP)
    const aiPayload = await buildPagePayload(settings, "https://chatgpt.com/");
    expect(aiPayload.enabled).toBe(true);
    expect(aiPayload.timezone?.identifier).toBe("Asia/Tokyo");
    expect(aiPayload.locale?.tag).toBe("ja-JP");
    expect(aiPayload.webrtcProtection).toBe(true);
    expect(aiPayload.locale?.filterVoices).toBeUndefined();

    const noSpeechSettings = makeProxySettings({
      proxyRouting: { ...settings.proxyRouting!, filterSpeechVoices: false },
    });
    const noSpeechPayload = await buildPagePayload(noSpeechSettings, "https://chatgpt.com/");
    expect(noSpeechPayload.locale?.filterVoices).toBe(false);

    // 2. google.com -> Google -> US Los Angeles (America/Los_Angeles, en-US)
    const usPayload = await buildPagePayload(settings, "https://www.google.com/");
    expect(usPayload.enabled).toBe(true);
    expect(usPayload.timezone?.identifier).toBe("America/Los_Angeles");
    expect(usPayload.locale?.tag).toBe("en-US");
    expect(usPayload.webrtcProtection).toBe(true);

    // 3. github.com -> Match -> Final -> Hong Kong (Asia/Hong_Kong, zh-HK)
    const hkPayload = await buildPagePayload(settings, "https://github.com/");
    expect(hkPayload.enabled).toBe(true);
    expect(hkPayload.timezone?.identifier).toBe("Asia/Hong_Kong");
    expect(hkPayload.locale?.tag).toMatch(/^zh-HK/i);

    // 4. bilibili.com -> GeositeCN -> DIRECT -> bypassed + WebRTC allowed!
    const cnPayload = await buildPagePayload(settings, "https://www.bilibili.com/");
    expect(cnPayload.enabled).toBe(false);
    expect(cnPayload.webrtcProtection).toBe(false);

    // Engine-level full CDP overrides (Timezone + Locale + Geolocation)
    const aiEngine = buildFullEngineOverridesForTab(settings, "https://chatgpt.com/");
    expect(aiEngine?.timezoneId).toBe("Asia/Tokyo");
    expect(aiEngine?.locale).toBe("ja-JP");
    expect(aiEngine?.geolocation?.latitude).toBeCloseTo(35.6762, 2);
    expect(buildFullEngineOverridesForTab(settings, "https://www.bilibili.com/")).toBeNull();

    // Accept-Language DNR per-tab plan never attaches a global rule onto DIRECT tabs
    expect(resolveAcceptLanguageFor(settings, "https://chatgpt.com/")).toMatch(/^ja-JP/);
    expect(resolveAcceptLanguageFor(settings, "https://www.google.com/")).toMatch(/^en-US/);
    expect(resolveAcceptLanguageFor(settings, "https://www.bilibili.com/")).toBeNull();

    const dnrPlan = planAcceptLanguageRules(settings, [
      { id: 1, url: "https://chatgpt.com/" },
      { id: 2, url: "https://www.google.com/" },
      { id: 3, url: "https://www.bilibili.com/" },
    ]);
    // Tab 3 (DIRECT) must NOT appear in any Accept-Language override rule, and no wildcard rule exists
    expect(dnrPlan.some((r) => "urlFilter" in r.condition)).toBe(false);
    expect(dnrPlan.flatMap((r) => ("tabIds" in r.condition ? r.condition.tabIds : []))).toEqual(
      expect.arrayContaining([1, 2])
    );
    expect(
      dnrPlan.flatMap((r) => ("tabIds" in r.condition ? r.condition.tabIds : []))
    ).not.toContain(3);
  });

  test("live ws:///connections frame captures GEOIP/sniffHost routes for domains outside rule-sets", async () => {
    const settings = makeProxySettings();
    await syncProxyRouting(settings, { triggerProbes: false, notifyOnChange: false });

    handleConnectionsFrame(
      JSON.stringify({
        connections: [
          {
            metadata: { host: "", sniffHost: "domestic-geoip.example" },
            chains: ["DIRECT"],
            rule: "GeoIP",
            rulePayload: "cn",
          },
        ],
      })
    );

    const payload = await buildPagePayload(settings, "https://domestic-geoip.example/");
    expect(payload.enabled).toBe(false);
    expect(payload.webrtcProtection).toBe(false);
  });

  test("triple CDP holdTab & revertAndDetachTab send and clear timezone, locale, and geolocation", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const attach = vi.fn(() => Promise.resolve(undefined));
    const detach = vi.fn(() => Promise.resolve(undefined));
    const sendCommand = vi.fn(
      (
        _target: ChromeDebugger.DebuggerSession,
        method: string,
        params?: Record<string, unknown>
      ) => {
        calls.push({ method, params });
        return Promise.resolve(undefined);
      }
    );
    const dbg: DebuggerLike = { attach, detach, sendCommand };
    const tracker = new TabSessionTracker();
    const gen1 = tracker.begin(10);

    await holdTab(
      dbg,
      tracker,
      10,
      "Asia/Tokyo",
      gen1,
      { protocolVersion: "1.3", childSessions: false },
      1,
      "ja-JP",
      { latitude: 35.6762, longitude: 139.6503, accuracy: 45 }
    );

    expect(calls).toEqual(
      expect.arrayContaining([
        { method: "Emulation.setTimezoneOverride", params: { timezoneId: "Asia/Tokyo" } },
        { method: "Emulation.setLocaleOverride", params: { locale: "ja-JP" } },
        {
          method: "Emulation.setGeolocationOverride",
          params: { latitude: 35.6762, longitude: 139.6503, accuracy: 45 },
        },
      ])
    );

    calls.length = 0;
    const gen2 = tracker.begin(10);
    await revertAndDetachTab(dbg, tracker, 10, gen2, 2);

    expect(calls).toEqual(
      expect.arrayContaining([
        { method: "Emulation.setTimezoneOverride", params: { timezoneId: "" } },
        { method: "Emulation.setLocaleOverride", params: { locale: "" } },
        { method: "Emulation.clearGeolocationOverride", params: {} },
      ])
    );
    expect(detach).toHaveBeenCalledWith({ tabId: 10 });
  });

  test("live ws:///connections ignores GeoSpoof-Probe chains so probing never pollutes observed routes", async () => {
    const settings = makeProxySettings();
    await syncProxyRouting(settings, { triggerProbes: false, notifyOnChange: false });

    handleConnectionsFrame(
      JSON.stringify({
        connections: [
          {
            metadata: { host: "checkip.amazonaws.com" },
            chains: ["🇯🇵 沪日IEPL-01", "GeoSpoof-Probe"],
            rule: "Match",
            rulePayload: "",
          },
        ],
      })
    );

    // checkip.amazonaws.com should still fall through to Match -> Final -> Hong Kong, NOT Tokyo!
    const payload = await buildPagePayload(settings, "https://checkip.amazonaws.com/");
    expect(payload.timezone?.identifier).toBe("Asia/Hong_Kong");
  });

  test("consistency auditor flags unaligned locale when Reported Language is off", async () => {
    const settings = makeProxySettings({ localeSpoofing: { mode: "off" } });
    await syncProxyRouting(settings, { triggerProbes: false, notifyOnChange: false });

    const insight = buildTabRoutingInsight(settings, "https://chatgpt.com/");
    expect(insight.proxyRoutingActive).toBe(true);
    expect(insight.warningCount).toBeGreaterThan(0);
    expect(insight.auditItems.find((i) => i.id === "locale")?.status).toBe("warn");
    expect(insight.auditItems.find((i) => i.id === "locale")?.action).toBe("enable_match_locale");
  });

  test("proxy closed enters calm auto-standby (zero errors, real local) and auto-resumes when proxy restarts", async () => {
    const settings = makeProxySettings({
      location: { latitude: 22.2842, longitude: 114.1759, accuracy: 45 },
      timezone: { identifier: "Asia/Hong_Kong", offset: 480, dstOffset: 0 },
    });
    const onChange = vi.fn(() => Promise.resolve());
    setProxyRoutingChangeHandler(onChange);

    // 1. Proxy running: chatgpt.com spoofs Japan
    await syncProxyRouting(settings, { triggerProbes: false, notifyOnChange: false });
    expect((await buildPagePayload(settings, "https://chatgpt.com/")).enabled).toBe(true);
    expect((await buildPagePayload(settings, "https://chatgpt.com/")).timezone?.identifier).toBe(
      "Asia/Tokyo"
    );

    // 2. Proxy closed: controller refuses connection -> smooth auto-standby
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("Failed to fetch")))
    );
    const offlineStatus = await syncProxyRouting(settings, {
      triggerProbes: false,
      notifyOnChange: true,
    });
    expect(offlineStatus.connected).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);

    // Must auto-pause spoofing & preserve real local signals (NOT leak stale Hong Kong!)
    const standbyPayload = await buildPagePayload(settings, "https://chatgpt.com/");
    expect(standbyPayload.enabled).toBe(false);
    expect(standbyPayload.webrtcProtection).toBe(false);
    expect(buildFullEngineOverridesForTab(settings, "https://chatgpt.com/")).toBeNull();
    expect(resolveAcceptLanguageFor(settings, "https://chatgpt.com/")).toBeNull();

    // Consistency audit reports calm standby with ZERO warnings
    const standbyInsight = buildTabRoutingInsight(settings, "https://chatgpt.com/");
    expect(standbyInsight.proxyRoutingActive).toBe(false);
    expect(standbyInsight.route?.rule).toBe("Standby");
    expect(standbyInsight.warningCount).toBe(0);
    expect(standbyInsight.auditItems[0]?.status).toBe("info");

    // 3. Proxy restarts: poll/sync reconnects and immediately restores split-tunnel spoofing
    mockMihomoFetch();
    const recovered = await pollProxyTopologyIfStale(settings);
    expect(recovered).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(2);
    const resumedPayload = await buildPagePayload(settings, "https://chatgpt.com/");
    expect(resumedPayload.enabled).toBe(true);
    expect(resumedPayload.timezone?.identifier).toBe("Asia/Tokyo");
  });

  test("adapts Clash Verge / vernesong mihomo Smart mode end-to-end (bridge cache, live multi-socket dedup, active nodes, pin/unpin)", async () => {
    let usFixed = "";
    const smartFetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/version")) {
        return Promise.resolve(
          new Response(JSON.stringify({ version: "alpha-smart-1348c4d", meta: true }), {
            status: 200,
          })
        );
      }
      if (url.endsWith("/configs")) {
        return Promise.resolve(new Response(JSON.stringify({ mode: "rule" }), { status: 200 }));
      }
      if (url.endsWith("/proxies")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              proxies: {
                AI: { name: "AI", type: "Selector", now: "United States" },
                Google: { name: "Google", type: "Selector", now: "United States" },
                Telegram: { name: "Telegram", type: "Selector", now: "United States" },
                Final: { name: "Final", type: "Selector", now: "Hong Kong" },
                "Hong Kong": { name: "Hong Kong", type: "Selector", now: "🇭🇰 HK-Edge-01" },
                "United States": {
                  name: "United States",
                  type: "Smart",
                  now: usFixed || "Smart - Select",
                  fixed: usFixed,
                  all: ["🇺🇸 US-Home-01", "🇺🇸 US-Home-02", "🇺🇸 US-Home-03"],
                },
                Japan: {
                  name: "Japan",
                  type: "Smart",
                  now: "Smart - Select",
                  fixed: "",
                  all: ["🇯🇵 JP-Transit-01", "🇯🇵 JP-Transit-02"],
                },
                "🇺🇸 US-Home-01": {
                  name: "🇺🇸 US-Home-01",
                  type: "Shadowsocks",
                  alive: true,
                },
                "🇺🇸 US-Home-02": {
                  name: "🇺🇸 US-Home-02",
                  type: "AnyTLS",
                  alive: true,
                },
                "🇺🇸 US-Home-03": {
                  name: "🇺🇸 US-Home-03",
                  type: "AnyTLS",
                  alive: true,
                },
                "🇯🇵 JP-Transit-01": { name: "🇯🇵 JP-Transit-01", type: "Shadowsocks", alive: true },
                "🇯🇵 JP-Transit-02": { name: "🇯🇵 JP-Transit-02", type: "Snell", alive: true },
                "🇭🇰 HK-Edge-01": { name: "🇭🇰 HK-Edge-01", type: "Shadowsocks", alive: true },
              },
            }),
            { status: 200 }
          )
        );
      }
      if (url.endsWith("/rules")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              rules: [
                { type: "RuleSet", payload: "Google", proxy: "Google" },
                { type: "RuleSet", payload: "Telegram", proxy: "Telegram" },
                { type: "RuleSet", payload: "JP", proxy: "Japan" },
                { type: "Match", payload: "", proxy: "Final" },
              ],
            }),
            { status: 200 }
          )
        );
      }
      if (url.endsWith("/health")) {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, ruleSetCount: 2, probeReady: true }), {
            status: 200,
          })
        );
      }
      if (url.endsWith("/rulesets")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ruleSets: [
                {
                  name: "Google",
                  behavior: "classical",
                  exactDomains: [],
                  suffixDomains: ["google.com"],
                  keywords: [],
                  ruleCount: 1,
                },
                {
                  name: "Telegram",
                  behavior: "classical",
                  exactDomains: [],
                  suffixDomains: ["telegram.org"],
                  keywords: [],
                  ruleCount: 1,
                },
              ],
            }),
            { status: 200 }
          )
        );
      }
      if (url.endsWith("/probe-cache")) {
        const now = Date.now();
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              cache: {
                "🇺🇸 US-Home-02": {
                  ip: "198.51.100.42",
                  latitude: 33.6829,
                  longitude: -117.8298,
                  city: "Irvine",
                  country: "US",
                  countryCode: "US",
                  timezone: "America/Los_Angeles",
                  provider: "ipinfo",
                  updatedAt: now,
                },
                "🇺🇸 US-Home-03": {
                  ip: "198.51.100.42",
                  latitude: 33.6829,
                  longitude: -117.8298,
                  city: "Irvine",
                  country: "US",
                  countryCode: "US",
                  timezone: "America/Los_Angeles",
                  provider: "ipinfo",
                  updatedAt: now,
                },
                "🇯🇵 JP-Transit-01": {
                  ip: "203.0.113.10",
                  latitude: 35.6893,
                  longitude: 139.6899,
                  city: "Tokyo",
                  country: "Japan",
                  countryCode: "JP",
                  timezone: "Asia/Tokyo",
                  provider: "ipinfo",
                  updatedAt: now,
                },
              },
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    });
    vi.stubGlobal("fetch", smartFetch);

    const settings = makeProxySettings({
      location: { latitude: 22.2842, longitude: 114.1759, accuracy: 45 },
      timezone: { identifier: "Asia/Hong_Kong", offset: 480, dstOffset: 0 },
    });
    const status = await syncProxyRouting(settings, {
      triggerProbes: false,
      notifyOnChange: false,
    });
    expect(status.connected).toBe(true);

    // 1. Active nodes list expands Smart group members and NEVER contains "Smart - Select"
    const activeNodeNames = status.activeNodes.map((n) => n.nodeName);
    expect(activeNodeNames).not.toContain("Smart - Select");
    expect(activeNodeNames).toEqual(
      expect.arrayContaining([
        "🇺🇸 US-Home-01",
        "🇺🇸 US-Home-02",
        "🇺🇸 US-Home-03",
        "🇯🇵 JP-Transit-01",
        "🇯🇵 JP-Transit-02",
        "🇭🇰 HK-Edge-01",
      ])
    );

    // 2. Cold-start pre-navigation picks an already-probed Irvine node instead of "Smart - Select" or HK fallback
    const coldPayload = await buildPagePayload(settings, "https://www.google.com/");
    expect(coldPayload.enabled).toBe(true);
    expect(coldPayload.timezone?.identifier).toBe("America/Los_Angeles");
    expect(coldPayload.location?.latitude).toBeCloseTo(33.6829, 3);
    expect(coldPayload.locale?.tag).toBe("en-US");

    // 3. Live ws:///connections with multiple sockets picks newest `start` timestamp without thrashing
    handleConnectionsFrame(
      JSON.stringify({
        connections: [
          {
            metadata: { host: "www.google.com" },
            chains: ["🇺🇸 US-Home-01", "United States", "Google"],
            rule: "RuleSet",
            rulePayload: "Google",
            start: "2026-12-31T16:00:00+08:00",
          },
          {
            metadata: { host: "www.google.com" },
            chains: ["🇺🇸 US-Home-02", "United States", "Google"],
            rule: "RuleSet",
            rulePayload: "Google",
            start: "2026-12-31T16:10:00+08:00",
          },
          {
            metadata: { host: "web.telegram.org" },
            chains: ["🇺🇸 US-Home-03", "United States", "Telegram"],
            rule: "RuleSet",
            rulePayload: "Telegram",
            start: "2026-12-31T16:12:00+08:00",
          },
        ],
      })
    );

    const googleInsight = buildTabRoutingInsight(settings, "https://www.google.com/");
    expect(googleInsight.route?.leafNode).toBe("🇺🇸 US-Home-02");
    expect(googleInsight.route?.dynamicGroup).toBe("United States");
    expect(googleInsight.route?.isDynamicPrediction).toBe(false);
    expect(googleInsight.nodeGeo?.source).toBe("probed");
    expect(googleInsight.nodeGeo?.locationName?.displayName).toBe("Irvine, US");
    expect(googleInsight.warningCount).toBe(0);

    const tgInsight = buildTabRoutingInsight(settings, "https://web.telegram.org/");
    expect(tgInsight.route?.leafNode).toBe("🇺🇸 US-Home-03");
    expect(tgInsight.route?.dynamicGroup).toBe("United States");

    // 4. Probing "Smart - Select" or a Smart group name is cleanly rejected as INVALID_NODE
    const badSentinel = await probeProxyNode("Smart - Select", settings.proxyRouting!);
    expect("error" in badSentinel && badSentinel.error).toBe("INVALID_NODE");
    const badGroup = await probeProxyNode("United States", settings.proxyRouting!);
    expect("error" in badGroup && badGroup.error).toBe("INVALID_NODE");

    // 5. Pinning Smart group (`fixed` set) is detected on topology poll and remaps live hosts
    usFixed = "🇺🇸 US-Home-03";
    vi.useFakeTimers();
    vi.advanceTimersByTime(5000);
    const changedOnPin = await pollProxyTopologyIfStale(settings);
    expect(changedOnPin).toBe(true);
    const pinnedInsight = buildTabRoutingInsight(settings, "https://www.google.com/");
    expect(pinnedInsight.route?.leafNode).toBe("🇺🇸 US-Home-03");
    expect(pinnedInsight.route?.dynamicGroup).toBeUndefined();
    expect(
      getProxyRoutingStatus(settings).activeGroups.find((g) => g.group === "United States")
        ?.isDynamic
    ).toBeUndefined();

    // 6. Unpinning Smart group back to auto mode (`fixed: ""`) is also detected
    usFixed = "";
    vi.advanceTimersByTime(5000);
    const changedOnUnpin = await pollProxyTopologyIfStale(settings);
    expect(changedOnUnpin).toBe(true);
    expect(
      getProxyRoutingStatus(settings).activeGroups.find((g) => g.group === "United States")
        ?.isDynamic
    ).toBe(true);
    vi.useRealTimers();
  });

  test("selectable GeoIP source defaults to ipinfo, passes provider to bridge, and rejects mismatched cache entries", async () => {
    const probeRequests: Array<{
      nodeName?: string;
      forceRefresh?: boolean;
      geoipProvider?: string;
    }> = [];
    let clearedBridgeCache = false;
    const now = Date.now();

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/version")) {
          return Promise.resolve(
            new Response(JSON.stringify({ version: "alpha-smart-1348c4d", meta: true }), {
              status: 200,
            })
          );
        }
        if (url.endsWith("/configs")) {
          return Promise.resolve(new Response(JSON.stringify({ mode: "rule" }), { status: 200 }));
        }
        if (url.endsWith("/proxies")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                proxies: {
                  Google: { name: "Google", type: "Selector", now: "🇺🇸 US-Home-03" },
                  "🇺🇸 US-Home-03": { name: "🇺🇸 US-Home-03", type: "Shadowsocks", alive: true },
                },
              }),
              { status: 200 }
            )
          );
        }
        if (url.endsWith("/rules")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                rules: [{ type: "Match", payload: "", proxy: "Google" }],
              }),
              { status: 200 }
            )
          );
        }
        if (url.endsWith("/health")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                ok: true,
                ruleSetCount: 0,
                probeReady: true,
                geoipProvider: "ipinfo",
              }),
              { status: 200 }
            )
          );
        }
        if (url.endsWith("/rulesets")) {
          return Promise.resolve(new Response(JSON.stringify({ ruleSets: [] }), { status: 200 }));
        }
        if (url.endsWith("/probe-cache")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                ok: true,
                cache: {
                  // Stale entry from geojs (should be skipped when geoipProvider === "ipinfo")
                  "🇺🇸 US-Home-03": {
                    ip: "198.51.100.42",
                    latitude: 33.7389,
                    longitude: -117.748,
                    city: "Irvine",
                    country: "United States",
                    countryCode: "US",
                    timezone: "America/Los_Angeles",
                    provider: "geojs",
                    updatedAt: now,
                  },
                },
              }),
              { status: 200 }
            )
          );
        }
        if (url.endsWith("/clear-probe-cache")) {
          clearedBridgeCache = true;
          return Promise.resolve(
            new Response(JSON.stringify({ ok: true, cleared: 1 }), { status: 200 })
          );
        }
        if (url.endsWith("/probe-node")) {
          const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
            nodeName?: string;
            forceRefresh?: boolean;
            geoipProvider?: string;
          };
          probeRequests.push(body);
          const isGeoJs = body.geoipProvider === "geojs";
          return Promise.resolve(
            new Response(
              JSON.stringify({
                ok: true,
                nodeName: body.nodeName,
                ip: "198.51.100.42",
                latitude: isGeoJs ? 33.7389 : 33.6829,
                longitude: isGeoJs ? -117.748 : -117.8298,
                city: "Irvine",
                country: isGeoJs ? "United States" : "US",
                countryCode: "US",
                timezone: "America/Los_Angeles",
                provider: isGeoJs ? "geojs" : "ipinfo",
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      })
    );

    const ipinfoSettings = makeProxySettings({
      proxyRouting: { ...DEFAULT_PROXY_ROUTING_SETTINGS, enabled: true, geoipProvider: "ipinfo" },
    });
    await syncProxyRouting(ipinfoSettings, { triggerProbes: false, notifyOnChange: false });

    // Stale geojs entry in /probe-cache was NOT hydrated when ipinfo is selected, so probing runs
    const res1 = await probeProxyNode("🇺🇸 US-Home-03", ipinfoSettings.proxyRouting!, false);
    expect("success" in res1 && res1.success).toBe(true);
    if ("success" in res1) {
      expect(res1.entry.geoipProvider).toBe("ipinfo");
      expect(res1.entry.location.latitude).toBeCloseTo(33.6829, 4);
    }
    expect(probeRequests).toHaveLength(1);
    expect(probeRequests[0]).toMatchObject({
      nodeName: "🇺🇸 US-Home-03",
      geoipProvider: "ipinfo",
    });

    // Repeat probe with same provider hits local cache (no extra network request)
    const resCached = await probeProxyNode("🇺🇸 US-Home-03", ipinfoSettings.proxyRouting!, false);
    expect("success" in resCached && resCached.success).toBe(true);
    expect(probeRequests).toHaveLength(1);

    // Switching to "geojs" triggers a fresh probe even with forceRefresh=false
    const geojsCfg = { ...ipinfoSettings.proxyRouting!, geoipProvider: "geojs" as const };
    const res2 = await probeProxyNode("🇺🇸 US-Home-03", geojsCfg, false);
    expect("success" in res2 && res2.success).toBe(true);
    if ("success" in res2) {
      expect(res2.entry.geoipProvider).toBe("geojs");
      expect(res2.entry.location.latitude).toBeCloseTo(33.7389, 4);
    }
    expect(probeRequests).toHaveLength(2);
    expect(probeRequests[1]).toMatchObject({
      nodeName: "🇺🇸 US-Home-03",
      geoipProvider: "geojs",
    });

    // Switching to "auto" reuses any fresh valid probed entry and passes "auto" when forced
    const autoCfg = { ...ipinfoSettings.proxyRouting!, geoipProvider: "auto" as const };
    const resAutoCached = await probeProxyNode("🇺🇸 US-Home-03", autoCfg, false);
    expect("success" in resAutoCached && resAutoCached.success).toBe(true);
    expect(probeRequests).toHaveLength(2);

    const resAutoForced = await probeProxyNode("🇺🇸 US-Home-03", autoCfg, true);
    expect("success" in resAutoForced && resAutoForced.success).toBe(true);
    expect(probeRequests).toHaveLength(3);
    expect(probeRequests[2]).toMatchObject({
      nodeName: "🇺🇸 US-Home-03",
      forceRefresh: true,
      geoipProvider: "auto",
    });

    // clearAllProbedGeoCache notifies bridge /clear-probe-cache
    const { clearAllProbedGeoCache } = await import("@/background/proxy-routing");
    await clearAllProbedGeoCache(ipinfoSettings.proxyRouting);
    expect(clearedBridgeCache).toBe(true);
  });
});
