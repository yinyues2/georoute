/**
 * Pure Mihomo / Clash routing rule evaluator and proxy-group dereferencer.
 *
 * Mirrors Mihomo's top-to-bottom rule evaluation so the extension can predict
 * each tab's outbound exit node *before* the page's first script executes
 * (zero cold-start race), while seamlessly incorporating live connection
 * observations (including GEOIP / IP-CIDR / dynamic rules) from ws:///connections.
 *
 * Pure & synchronous — no browser APIs, 100% unit-testable.
 */

import type { SiteGroupLookup } from "@/shared/site-groups/matcher";
import { NO_SITE_GROUPS } from "@/shared/site-groups/matcher";
import { hostToASCII } from "@/shared/utils/idn";
import type {
  CompiledRuleSet,
  MihomoMode,
  MihomoProxyInfo,
  MihomoRuleEntry,
  ObservedHostRoute,
  ResolvedProxyRoute,
  SerializedRuleSet,
} from "./types";

const BUILTIN_DIRECT_NAMES = new Set(["DIRECT", "PASS"]);
const BUILTIN_REJECT_NAMES = new Set(["REJECT", "REJECT-DROP"]);
const GROUP_TYPES = new Set(["Selector", "URLTest", "Fallback", "LoadBalance", "Relay", "Smart"]);
const DYNAMIC_GROUP_TYPES = new Set(["Smart", "LoadBalance"]);
/**
 * Placeholder `now` string emitted by vernesong/mihomo Smart groups when
 * `fixed` is empty (auto LightGBM/ASN selection active). Never a real proxy node.
 */
const SMART_AUTO_SENTINEL_RE = /^smart\s*[-–—]\s*select$/i;

/** Common two-part public suffixes so sibling subdomain Smart affinity stays accurate. */
const TWO_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "co.jp",
  "ne.jp",
  "or.jp",
  "ac.jp",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "com.hk",
  "com.tw",
  "org.tw",
  "com.au",
  "net.au",
  "org.au",
  "co.kr",
  "com.sg",
  "com.br",
  "com.mx",
]);

/** Normalize a hostname from URL or Mihomo metadata to lowercase ASCII without port/dot. */
export function normalizeRouteHost(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  let host = raw.trim().toLowerCase();
  if (!host) return null;
  // Strip IPv6 brackets or trailing :port if present in metadata
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end !== -1) host = host.slice(1, end);
  } else {
    const colon = host.indexOf(":");
    if (colon !== -1 && host.indexOf(":", colon + 1) === -1) {
      host = host.slice(0, colon);
    }
  }
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return null;
  // Keep raw IPv4/IPv6 as-is; convert IDN domains to ASCII punycode
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":")) {
    return host;
  }
  return hostToASCII(host) ?? host;
}

/** Extract normalized hostname from a URL string. */
export function hostFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return normalizeRouteHost(parsed.hostname);
  } catch {
    return null;
  }
}

/** True for localhost, loopback, RFC1918 private IPv4, link-local, or .local/.lan hosts. */
export function isPrivateOrLanHost(host: string): boolean {
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa") ||
    host === "::1"
  ) {
    return true;
  }
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  return false;
}

export function isDirectTarget(name: string): boolean {
  return BUILTIN_DIRECT_NAMES.has(name.toUpperCase());
}

export function isRejectTarget(name: string): boolean {
  return BUILTIN_REJECT_NAMES.has(name.toUpperCase());
}

export function isProxyGroupType(type: string): boolean {
  return GROUP_TYPES.has(type);
}

export function isDynamicGroupType(type: string): boolean {
  return DYNAMIC_GROUP_TYPES.has(type);
}

/** True for placeholder values such as vernesong/mihomo's `"Smart - Select"`. */
export function isSmartAutoSentinel(name: string | undefined | null): boolean {
  if (!name || typeof name !== "string") return false;
  return SMART_AUTO_SENTINEL_RE.test(name.trim());
}

/** Result of dereferencing a Mihomo policy group chain. */
export interface LeafProxyResolution {
  leafNode: string;
  isDirect: boolean;
  isReject: boolean;
  /** True when traversal hit an unfixed Smart or LoadBalance group. */
  isDynamic?: boolean;
  /** Name of the unfixed dynamic group (e.g. "United States", "Japan"). */
  dynamicGroup?: string;
  /** Type of the unfixed dynamic group ("Smart" | "LoadBalance"). */
  dynamicGroupType?: string;
  /** Reachable concrete leaf nodes inside `dynamicGroup` (in declaration order). */
  candidateLeaves?: string[];
  /** True if DIRECT/COMPATIBLE is among the dynamic group's reachable members. */
  dynamicHasDirect?: boolean;
  /** True if REJECT is among the dynamic group's reachable members. */
  dynamicHasReject?: boolean;
}

/**
 * Return the concrete next hop for a policy group when it has a deterministic
 * selection, or `null` when it is an unfixed dynamic group (`Smart` / `LoadBalance`).
 */
function getDeterministicGroupTarget(
  entry: MihomoProxyInfo,
  proxies: Readonly<Record<string, MihomoProxyInfo>>
): string | null {
  if (!isProxyGroupType(entry.type)) return null;

  if (isDynamicGroupType(entry.type)) {
    // 1. Explicit manual pin on Mihomo Smart groups (`fixed` field)
    const fixed = typeof entry.fixed === "string" ? entry.fixed.trim() : "";
    if (fixed && !isSmartAutoSentinel(fixed)) {
      return fixed;
    }
    // 2. Non-sentinel concrete `now` pointing to an actual proxy/builtin target
    const now = typeof entry.now === "string" ? entry.now.trim() : "";
    if (
      now &&
      !isSmartAutoSentinel(now) &&
      (isDirectTarget(now) ||
        isRejectTarget(now) ||
        now.toUpperCase() === "COMPATIBLE" ||
        now in proxies ||
        (Array.isArray(entry.all) && entry.all.includes(now)))
    ) {
      return now;
    }
    // Unfixed Smart ("Smart - Select" / "") or LoadBalance ("")
    return null;
  }

  const now = typeof entry.now === "string" ? entry.now.trim() : "";
  return now || null;
}

/**
 * Recursively collect all reachable concrete leaf proxy names under a group
 * (following deterministic subgroups and expanding unfixed dynamic subgroups).
 */
export function collectGroupCandidateLeaves(
  groupName: string,
  proxies: Readonly<Record<string, MihomoProxyInfo>>
): { leaves: string[]; hasDirect: boolean; hasReject: boolean } {
  const leaves: string[] = [];
  const seenLeaves = new Set<string>();
  const visitedGroups = new Set<string>();
  let hasDirect = false;
  let hasReject = false;

  const walk = (name: string, depth: number): void => {
    if (!name || depth > 16 || name === "GeoSpoof-Probe" || isSmartAutoSentinel(name)) return;
    if (isDirectTarget(name) || name.toUpperCase() === "COMPATIBLE") {
      hasDirect = true;
      return;
    }
    if (isRejectTarget(name)) {
      hasReject = true;
      return;
    }

    const entry = proxies[name];
    if (!entry || !isProxyGroupType(entry.type)) {
      if (!seenLeaves.has(name)) {
        seenLeaves.add(name);
        leaves.push(name);
      }
      return;
    }

    if (visitedGroups.has(name)) return;
    visitedGroups.add(name);

    const deterministicNext = getDeterministicGroupTarget(entry, proxies);
    if (deterministicNext) {
      walk(deterministicNext, depth + 1);
      return;
    }

    if (Array.isArray(entry.all)) {
      for (const member of entry.all) {
        walk(member, depth + 1);
      }
    }
  };

  walk(groupName, 0);
  return { leaves, hasDirect, hasReject };
}

function pickRepresentativeLeaf(
  leaves: readonly string[],
  proxies: Readonly<Record<string, MihomoProxyInfo>>,
  preferCandidate?: (candidates: readonly string[]) => string | null
): string {
  if (leaves.length === 0) return "";
  if (preferCandidate) {
    const preferred = preferCandidate(leaves);
    if (preferred && leaves.includes(preferred)) {
      return preferred;
    }
  }
  const alive = leaves.find((leaf) => proxies[leaf]?.alive !== false);
  return alive ?? leaves[0];
}

/**
 * Recursively dereference a policy group name to its current final leaf node.
 * Guards against cycles, handles DIRECT / REJECT / COMPATIBLE cleanly, and
 * detects unfixed Mihomo Smart / LoadBalance groups without returning the
 * `"Smart - Select"` sentinel string.
 */
export function resolveLeafProxy(
  target: string,
  proxies: Readonly<Record<string, MihomoProxyInfo>>
): LeafProxyResolution {
  let current = target;
  const visited = new Set<string>();

  for (let depth = 0; depth < 32; depth++) {
    if (!current || isDirectTarget(current)) {
      return { leafNode: "DIRECT", isDirect: true, isReject: false };
    }
    if (isRejectTarget(current)) {
      return { leafNode: current.toUpperCase(), isDirect: false, isReject: true };
    }
    if (current.toUpperCase() === "COMPATIBLE") {
      return { leafNode: "DIRECT", isDirect: true, isReject: false };
    }
    if (visited.has(current)) {
      break;
    }
    visited.add(current);

    const entry = proxies[current];
    if (!entry || !isProxyGroupType(entry.type)) {
      return { leafNode: current, isDirect: false, isReject: false };
    }

    const deterministicNext = getDeterministicGroupTarget(entry, proxies);
    if (deterministicNext) {
      current = deterministicNext;
      continue;
    }

    if (isDynamicGroupType(entry.type)) {
      const { leaves, hasDirect, hasReject } = collectGroupCandidateLeaves(current, proxies);
      const representative = pickRepresentativeLeaf(leaves, proxies);
      if (!representative && hasDirect) {
        return {
          leafNode: "DIRECT",
          isDirect: true,
          isReject: false,
          isDynamic: true,
          dynamicGroup: current,
          dynamicGroupType: entry.type,
          candidateLeaves: [],
          dynamicHasDirect: true,
          dynamicHasReject: hasReject,
        };
      }
      if (!representative && hasReject) {
        return {
          leafNode: "REJECT",
          isDirect: false,
          isReject: true,
          isDynamic: true,
          dynamicGroup: current,
          dynamicGroupType: entry.type,
          candidateLeaves: [],
          dynamicHasDirect: false,
          dynamicHasReject: true,
        };
      }
      return {
        leafNode: representative || current,
        isDirect: false,
        isReject: false,
        isDynamic: true,
        dynamicGroup: current,
        dynamicGroupType: entry.type,
        candidateLeaves: leaves,
        dynamicHasDirect: hasDirect,
        dynamicHasReject: hasReject,
      };
    }

    // Deterministic group with empty `now` (e.g. empty subscription)
    return { leafNode: current, isDirect: false, isReject: false };
  }

  return {
    leafNode: current || "DIRECT",
    isDirect: isDirectTarget(current),
    isReject: isRejectTarget(current),
  };
}

/** Extract an approximate registrable site key (eTLD+1) for Smart domain affinity. */
function extractSiteKey(hostname: string): string {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.includes(":")) {
    return hostname;
  }
  const labels = hostname.split(".").filter(Boolean);
  if (labels.length <= 2) return hostname;
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

/** Check whether an observed live route is still reachable under a dynamic group. */
function isObservedValidForDynamic(
  observed: ObservedHostRoute,
  fresh: LeafProxyResolution
): boolean {
  if (observed.isDirect) return fresh.dynamicHasDirect === true;
  if (observed.isReject) return fresh.dynamicHasReject === true;
  if (!observed.leafNode || isSmartAutoSentinel(observed.leafNode)) return false;
  if (!(fresh.candidateLeaves ?? []).includes(observed.leafNode)) return false;
  if (
    Array.isArray(observed.chains) &&
    observed.chains.length > 1 &&
    fresh.dynamicGroup &&
    !observed.chains.includes(fresh.dynamicGroup)
  ) {
    return false;
  }
  return true;
}

/**
 * Predict the best concrete leaf node for an unfixed Smart/LoadBalance group
 * before `ws:///connections` observes the exact hostname:
 *   1. Most recent observed sibling-domain route through this same dynamic group
 *      (matches Mihomo Smart's eTLD+1 / ASN stickiness)
 *   2. Most recent observed route through this same dynamic group
 *   3. Caller's preferred candidate (e.g. already-probed or manually overridden alive node)
 *   4. First alive candidate leaf in `fresh.candidateLeaves`
 */
function predictDynamicRouteLeaf(args: {
  hostname: string;
  fresh: LeafProxyResolution;
  proxies: Readonly<Record<string, MihomoProxyInfo>>;
  observedRoutes: ReadonlyMap<string, ObservedHostRoute>;
  observedTtlMs: number;
  nowMs: number;
  preferCandidate?: (candidates: readonly string[]) => string | null;
}): string {
  const { hostname, fresh, proxies, observedRoutes, observedTtlMs, nowMs, preferCandidate } = args;
  const candidates = fresh.candidateLeaves ?? [];
  if (candidates.length === 0) return fresh.leafNode;

  const candidateSet = new Set(candidates);
  const hostSiteKey = extractSiteKey(hostname);
  const cutoff = nowMs - observedTtlMs;

  let bestSiblingLeaf: string | null = null;
  let bestSiblingAt = -1;
  let bestGroupLeaf: string | null = null;
  let bestGroupAt = -1;

  for (const obs of observedRoutes.values()) {
    if (obs.updatedAt < cutoff) continue;
    if (obs.isDirect || obs.isReject || !obs.leafNode || isSmartAutoSentinel(obs.leafNode)) {
      continue;
    }
    if (!candidateSet.has(obs.leafNode)) continue;
    if (
      Array.isArray(obs.chains) &&
      obs.chains.length > 1 &&
      fresh.dynamicGroup &&
      !obs.chains.includes(fresh.dynamicGroup)
    ) {
      continue;
    }

    if (obs.updatedAt >= bestGroupAt) {
      bestGroupAt = obs.updatedAt;
      bestGroupLeaf = obs.leafNode;
    }
    if (extractSiteKey(obs.host) === hostSiteKey && obs.updatedAt >= bestSiblingAt) {
      bestSiblingAt = obs.updatedAt;
      bestSiblingLeaf = obs.leafNode;
    }
  }

  if (bestSiblingLeaf) return bestSiblingLeaf;
  if (bestGroupLeaf) return bestGroupLeaf;
  return pickRepresentativeLeaf(candidates, proxies, preferCandidate) || fresh.leafNode;
}

/**
 * Compile a serialized RuleSet (from Companion Bridge or storage) into fast lookup Sets.
 */
export function compileSerializedRuleSet(raw: SerializedRuleSet): CompiledRuleSet {
  return {
    name: raw.name,
    behavior: raw.behavior,
    exactDomains: new Set(raw.exactDomains.map((d) => d.toLowerCase())),
    suffixDomains: new Set(raw.suffixDomains.map((d) => d.toLowerCase())),
    keywords: raw.keywords.map((k) => k.toLowerCase()).filter(Boolean),
    ruleCount: raw.ruleCount,
  };
}

/**
 * Match `hostname` against a compiled Mihomo rule-set.
 * Checks exact domains, every dot-suffix label of hostname, and domain keywords.
 */
export function matchCompiledRuleSet(hostname: string, ruleSet: CompiledRuleSet): boolean {
  if (ruleSet.exactDomains.has(hostname)) return true;
  if (ruleSet.suffixDomains.size > 0) {
    let cursor = hostname;
    while (cursor.length > 0) {
      if (ruleSet.suffixDomains.has(cursor)) return true;
      const dot = cursor.indexOf(".");
      if (dot === -1) break;
      cursor = cursor.slice(dot + 1);
    }
  }
  for (const kw of ruleSet.keywords) {
    if (hostname.includes(kw)) return true;
  }
  return false;
}

/**
 * Built-in fallback hints used ONLY when Companion Bridge has not supplied
 * the exact local ruleset file. Maps common community rule-set names to
 * built-in geosite tokens and well-known domains so pure-extension mode still
 * pre-classifies major services accurately before the first network packet.
 */
const CN_DIRECT_DOMAINS = [
  "cn",
  "bilibili.com",
  "bilivideo.com",
  "hdslb.com",
  "baidu.com",
  "bdstatic.com",
  "taobao.com",
  "tmall.com",
  "alicdn.com",
  "aliyun.com",
  "aliyuncs.com",
  "alipay.com",
  "jd.com",
  "360buyimg.com",
  "qq.com",
  "wechat.com",
  "weixin.qq.com",
  "tencent.com",
  "zhihu.com",
  "zhimg.com",
  "xiaohongshu.com",
  "xhscdn.com",
  "douyin.com",
  "bytedance.com",
  "feishu.cn",
  "dingtalk.com",
  "weibo.com",
  "sina.com.cn",
  "163.com",
  "126.com",
  "csdn.net",
  "douban.com",
  "iqiyi.com",
  "youku.com",
  "meituan.com",
  "pinduoduo.com",
  "kuaishou.com",
  "mi.com",
  "huawei.com",
  "amap.com",
  "ctrip.com",
  "12306.cn",
];

const RULESET_FALLBACK_HINTS: Record<string, { geosites?: string[]; suffixes?: string[] }> = {
  geositecn: { geosites: ["geosite:cn"], suffixes: CN_DIRECT_DOMAINS },
  direct_domain: { geosites: ["geosite:cn"], suffixes: CN_DIRECT_DOMAINS },
  chinadns_domain: { geosites: ["geosite:cn"], suffixes: CN_DIRECT_DOMAINS },
  china: { geosites: ["geosite:cn"], suffixes: CN_DIRECT_DOMAINS },
  cn: { geosites: ["geosite:cn"], suffixes: CN_DIRECT_DOMAINS },
  domestic: { geosites: ["geosite:cn"], suffixes: CN_DIRECT_DOMAINS },
  direct: { geosites: ["geosite:cn"], suffixes: CN_DIRECT_DOMAINS },
  finance: {
    suffixes: [
      "paypal.com",
      "stripe.com",
      "wise.com",
      "binance.com",
      "okx.com",
      "coinbase.com",
      "bybit.com",
      "kraken.com",
      "interactivebrokers.com",
    ],
  },
  private: { suffixes: ["local", "lan", "localhost"] },
  lan: { suffixes: ["local", "lan", "localhost"] },
  ai: {
    geosites: ["geosite:category-ai-!cn", "geosite:openai", "geosite:anthropic"],
    suffixes: [
      "openai.com",
      "chatgpt.com",
      "oaistatic.com",
      "oaiusercontent.com",
      "anthropic.com",
      "claude.ai",
      "claude.com",
      "gemini.google.com",
      "aistudio.google.com",
      "generativelanguage.googleapis.com",
      "perplexity.ai",
      "grok.com",
      "x.ai",
      "poe.com",
      "cursor.sh",
      "cursor.com",
      "copilot.microsoft.com",
      "midjourney.com",
    ],
  },
  openai: {
    geosites: ["geosite:openai"],
    suffixes: ["openai.com", "chatgpt.com", "oaistatic.com", "oaiusercontent.com"],
  },
  google: {
    geosites: ["geosite:google"],
    suffixes: [
      "google.com",
      "googleapis.com",
      "gstatic.com",
      "googleusercontent.com",
      "gmail.com",
      "youtube.com",
      "youtu.be",
      "ytimg.com",
      "googlevideo.com",
    ],
  },
  youtube: {
    geosites: ["geosite:youtube"],
    suffixes: ["youtube.com", "youtu.be", "ytimg.com", "googlevideo.com"],
  },
  meta: {
    geosites: ["geosite:meta", "geosite:facebook", "geosite:instagram"],
    suffixes: [
      "facebook.com",
      "fb.com",
      "instagram.com",
      "threads.net",
      "whatsapp.com",
      "meta.com",
      "meta.ai",
    ],
  },
  instagram: {
    geosites: ["geosite:instagram"],
    suffixes: ["instagram.com", "cdninstagram.com"],
  },
  discord: {
    geosites: ["geosite:discord"],
    suffixes: ["discord.com", "discord.gg", "discordapp.com", "discordapp.net"],
  },
  reddit: {
    geosites: ["geosite:reddit"],
    suffixes: ["reddit.com", "redd.it", "redditmedia.com", "redditstatic.com"],
  },
  telegram: {
    geosites: ["geosite:telegram"],
    suffixes: ["telegram.org", "t.me", "telegra.ph", "tdesktop.com"],
  },
  tiktok: {
    geosites: ["geosite:tiktok"],
    suffixes: ["tiktok.com", "tiktokv.com", "tiktokcdn.com", "musical.ly"],
  },
  line: {
    geosites: ["geosite:line"],
    suffixes: ["line.me", "line-apps.com", "line-scdn.net"],
  },
  twitter: {
    geosites: ["geosite:twitter"],
    suffixes: ["twitter.com", "x.com", "twimg.com", "t.co"],
  },
  netflix: {
    geosites: ["geosite:netflix"],
    suffixes: ["netflix.com", "nflxvideo.net", "nflximg.net"],
  },
  github: {
    geosites: ["geosite:github"],
    suffixes: ["github.com", "githubusercontent.com", "githubassets.com", "github.io"],
  },
  apple: {
    geosites: ["geosite:apple"],
    suffixes: ["apple.com", "icloud.com", "mzstatic.com"],
  },
  microsoft: {
    geosites: ["geosite:microsoft"],
    suffixes: ["microsoft.com", "live.com", "office.com", "bing.com", "msn.com"],
  },
  spotify: {
    geosites: ["geosite:spotify"],
    suffixes: ["spotify.com", "scdn.co"],
  },
  adobe: {
    geosites: ["geosite:adobe"],
    suffixes: ["adobe.com", "adobe.io"],
  },
};

function matchesSuffix(hostname: string, suffix: string): boolean {
  const s = suffix.toLowerCase().replace(/^\.+/, "");
  return hostname === s || hostname.endsWith(`.${s}`);
}

function matchFallbackRuleSetName(
  hostname: string,
  ruleSetName: string,
  siteGroups: SiteGroupLookup
): boolean {
  const normalized = ruleSetName.toLowerCase().replace(/[-_\s]no[-_\s]resolve$/i, "");
  const hint = RULESET_FALLBACK_HINTS[normalized];
  if (!hint) return false;
  if (hint.geosites) {
    for (const token of hint.geosites) {
      if (siteGroups.has(token, hostname)) return true;
    }
  }
  if (hint.suffixes) {
    for (const s of hint.suffixes) {
      if (matchesSuffix(hostname, s)) return true;
    }
  }
  return false;
}

/**
 * Evaluate Mihomo's ordered rules list against a normalized ASCII hostname.
 */
export function evaluateMihomoRules(
  hostname: string,
  rules: readonly MihomoRuleEntry[],
  proxies: Readonly<Record<string, MihomoProxyInfo>>,
  ruleSets: ReadonlyMap<string, CompiledRuleSet>,
  siteGroups: SiteGroupLookup = NO_SITE_GROUPS
): ResolvedProxyRoute | null {
  if (isPrivateOrLanHost(hostname)) {
    return {
      matched: true,
      isDirect: true,
      isReject: false,
      leafNode: "DIRECT",
      proxyGroup: "LAN",
      rule: "Lan",
      rulePayload: hostname,
      source: "lan",
    };
  }

  for (const rule of rules) {
    const type = rule.type;
    const payload = rule.payload ?? "";
    let hit = false;

    switch (type) {
      case "Domain":
      case "DOMAIN": {
        hit = hostname === payload.toLowerCase();
        break;
      }
      case "DomainSuffix":
      case "DOMAIN-SUFFIX": {
        hit = matchesSuffix(hostname, payload);
        break;
      }
      case "DomainKeyword":
      case "DOMAIN-KEYWORD": {
        hit = payload.length > 0 && hostname.includes(payload.toLowerCase());
        break;
      }
      case "DomainRegex":
      case "DOMAIN-REGEX": {
        if (payload.length > 0 && payload.length <= 256) {
          try {
            hit = new RegExp(payload, "i").test(hostname);
          } catch {
            hit = false;
          }
        }
        break;
      }
      case "GeoSite":
      case "GEOSITE": {
        const token = `geosite:${payload.toLowerCase()}`;
        hit = siteGroups.has(token, hostname);
        break;
      }
      case "RuleSet":
      case "RULE-SET": {
        const compiled = ruleSets.get(payload);
        if (compiled) {
          hit = matchCompiledRuleSet(hostname, compiled);
        } else {
          hit = matchFallbackRuleSetName(hostname, payload, siteGroups);
        }
        break;
      }
      case "Match":
      case "MATCH": {
        hit = true;
        break;
      }
      default:
        // IP-based rules (GeoIP, IPCIDR, ProcessName) cannot be evaluated offline
        // from a hostname alone; live ws:///connections observations cover them.
        hit = false;
        break;
    }

    if (hit) {
      const resolved = resolveLeafProxy(rule.proxy, proxies);
      return {
        matched: true,
        isDirect: resolved.isDirect,
        isReject: resolved.isReject,
        leafNode: resolved.leafNode,
        proxyGroup: rule.proxy,
        ...(resolved.isDynamic
          ? {
              dynamicGroup: resolved.dynamicGroup,
              dynamicGroupType: resolved.dynamicGroupType,
              isDynamicPrediction: true,
            }
          : {}),
        rule: type,
        rulePayload: payload,
        source: "rule",
      };
    }
  }

  return null;
}

/**
 * Master route resolver combining Mihomo mode, live observed connections (with
 * instant policy-group switch remapping & Smart/LoadBalance per-host retention),
 * and pre-navigation rule evaluation.
 */
export function resolveRouteForHost(args: {
  hostname: string;
  mode: MihomoMode;
  proxies: Readonly<Record<string, MihomoProxyInfo>>;
  rules: readonly MihomoRuleEntry[];
  ruleSets: ReadonlyMap<string, CompiledRuleSet>;
  observedRoutes: ReadonlyMap<string, ObservedHostRoute>;
  siteGroups?: SiteGroupLookup;
  /** Optional tie-breaker for dynamic Smart/LoadBalance candidate prediction. */
  preferCandidate?: (candidates: readonly string[]) => string | null;
  /** Maximum age for observed route entries (default 30 minutes). */
  observedTtlMs?: number;
  nowMs?: number;
}): ResolvedProxyRoute | null {
  const {
    hostname,
    mode,
    proxies,
    rules,
    ruleSets,
    observedRoutes,
    siteGroups = NO_SITE_GROUPS,
    preferCandidate,
    observedTtlMs = 30 * 60 * 1000,
    nowMs = Date.now(),
  } = args;

  if (isPrivateOrLanHost(hostname)) {
    return {
      matched: true,
      isDirect: true,
      isReject: false,
      leafNode: "DIRECT",
      proxyGroup: "LAN",
      rule: "Lan",
      rulePayload: hostname,
      source: "lan",
    };
  }

  if (mode === "direct") {
    return {
      matched: true,
      isDirect: true,
      isReject: false,
      leafNode: "DIRECT",
      proxyGroup: "DIRECT",
      rule: "Mode",
      rulePayload: "direct",
      source: "direct-mode",
    };
  }

  const observed = observedRoutes.get(hostname);
  const freshObserved =
    observed && nowMs - observed.updatedAt <= observedTtlMs ? observed : undefined;

  if (mode === "global") {
    const resolved = resolveLeafProxy("GLOBAL", proxies);
    if (resolved.isDynamic) {
      if (freshObserved && isObservedValidForDynamic(freshObserved, resolved)) {
        return {
          matched: true,
          isDirect: freshObserved.isDirect,
          isReject: freshObserved.isReject,
          leafNode: freshObserved.leafNode,
          proxyGroup: "GLOBAL",
          dynamicGroup: resolved.dynamicGroup,
          dynamicGroupType: resolved.dynamicGroupType,
          isDynamicPrediction: false,
          rule: "Mode",
          rulePayload: "global",
          source: "global",
        };
      }
      const predicted = predictDynamicRouteLeaf({
        hostname,
        fresh: resolved,
        proxies,
        observedRoutes,
        observedTtlMs,
        nowMs,
        preferCandidate,
      });
      return {
        matched: true,
        isDirect: resolved.isDirect,
        isReject: resolved.isReject,
        leafNode: predicted,
        proxyGroup: "GLOBAL",
        dynamicGroup: resolved.dynamicGroup,
        dynamicGroupType: resolved.dynamicGroupType,
        isDynamicPrediction: true,
        rule: "Mode",
        rulePayload: "global",
        source: "global",
      };
    }
    return {
      matched: true,
      isDirect: resolved.isDirect,
      isReject: resolved.isReject,
      leafNode: resolved.leafNode,
      proxyGroup: "GLOBAL",
      rule: "Mode",
      rulePayload: "global",
      source: "global",
    };
  }

  // Rule mode:
  // 1. Check live observed route from Mihomo /connections (captures GeoIP, IPCIDR,
  //    exact RuleSet matches, and per-host Smart/LoadBalance leaf selections).
  //    - If the matched group is deterministic (Selector/URLTest/Fallback/fixed Smart),
  //      immediately remap to its current leaf so manual switches take effect instantly.
  //    - If the matched group traverses an unfixed Smart/LoadBalance group, preserve
  //      the host's live observed leaf while it remains reachable in that dynamic group,
  //      and remap cleanly if the user switched the outer group to a different region/group.
  if (freshObserved) {
    if (
      freshObserved.proxyGroup &&
      !isDirectTarget(freshObserved.proxyGroup) &&
      !isRejectTarget(freshObserved.proxyGroup) &&
      proxies[freshObserved.proxyGroup]
    ) {
      const fresh = resolveLeafProxy(freshObserved.proxyGroup, proxies);
      if (fresh.isDynamic) {
        if (isObservedValidForDynamic(freshObserved, fresh)) {
          return {
            matched: true,
            isDirect: freshObserved.isDirect,
            isReject: freshObserved.isReject,
            leafNode: freshObserved.leafNode,
            proxyGroup: freshObserved.proxyGroup,
            dynamicGroup: fresh.dynamicGroup,
            dynamicGroupType: fresh.dynamicGroupType,
            isDynamicPrediction: false,
            rule: freshObserved.rule,
            rulePayload: freshObserved.rulePayload,
            source: "observed",
          };
        }
        const predicted = predictDynamicRouteLeaf({
          hostname,
          fresh,
          proxies,
          observedRoutes,
          observedTtlMs,
          nowMs,
          preferCandidate,
        });
        return {
          matched: true,
          isDirect: fresh.isDirect,
          isReject: fresh.isReject,
          leafNode: predicted,
          proxyGroup: freshObserved.proxyGroup,
          dynamicGroup: fresh.dynamicGroup,
          dynamicGroupType: fresh.dynamicGroupType,
          isDynamicPrediction: true,
          rule: freshObserved.rule,
          rulePayload: freshObserved.rulePayload,
          source: "observed",
        };
      }

      return {
        matched: true,
        isDirect: fresh.isDirect,
        isReject: fresh.isReject,
        leafNode: fresh.leafNode,
        proxyGroup: freshObserved.proxyGroup,
        rule: freshObserved.rule,
        rulePayload: freshObserved.rulePayload,
        source: "observed",
      };
    }

    if (!isSmartAutoSentinel(freshObserved.leafNode)) {
      return {
        matched: true,
        isDirect: freshObserved.isDirect,
        isReject: freshObserved.isReject,
        leafNode: freshObserved.leafNode,
        proxyGroup: freshObserved.proxyGroup,
        rule: freshObserved.rule,
        rulePayload: freshObserved.rulePayload,
        source: "observed",
      };
    }
  }

  // 2. Pre-navigation rule evaluation (zero cold-start race!)
  const ruleRoute = evaluateMihomoRules(hostname, rules, proxies, ruleSets, siteGroups);
  if (ruleRoute && ruleRoute.isDynamicPrediction && ruleRoute.proxyGroup) {
    const fresh = resolveLeafProxy(ruleRoute.proxyGroup, proxies);
    if (fresh.isDynamic) {
      const predicted = predictDynamicRouteLeaf({
        hostname,
        fresh,
        proxies,
        observedRoutes,
        observedTtlMs,
        nowMs,
        preferCandidate,
      });
      return {
        ...ruleRoute,
        leafNode: predicted,
        dynamicGroup: fresh.dynamicGroup,
        dynamicGroupType: fresh.dynamicGroupType,
        isDynamicPrediction: true,
      };
    }
  }
  return ruleRoute;
}
