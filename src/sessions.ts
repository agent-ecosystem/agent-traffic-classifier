import type {
  ReferenceFloor,
  AgentSeed,
  BrowserFamily,
  ClassifiedEntry,
  ClassifyResult,
  IpCorrelationOptions,
  LogEntry,
  ScannerOptions,
  SessionOptions,
  SessionProfile,
  SignalClassifyResult,
  SignalEntry,
  SpoofedBrowserOptions,
} from './types.js';
import {
  DEFAULT_WINDOW_SECONDS,
  DEFAULT_PROXY_WINDOW_SECONDS,
  DEFAULT_PROXY_AGENT,
} from './defaults/sessions.js';
import {
  CATEGORY_AGENT,
  CATEGORY_HUMAN,
  CATEGORY_PROGRAMMATIC,
  CATEGORY_SCANNER,
  CATEGORY_SPOOFED_BROWSER,
  UNIDENTIFIED_AGENT,
} from './defaults/categories.js';
import { SPOOFED_BROWSER_NAME } from './defaults/agents.js';
import {
  DEFAULT_PROBE_PATTERNS,
  DEFAULT_SCANNER_CATEGORIES,
  DEFAULT_SCANNER_MIN_PROBES,
  DEFAULT_SCANNER_WINDOW_SECONDS,
  SCANNER_NAME,
  isProbeRequest,
} from './defaults/scanner.js';

/**
 * True when `referrer` is a URL on `domain` or one of its subdomains. Compares
 * hosts, not substrings: a fake `https://www.google.com/search?q=example.com`
 * must not count as navigation within example.com. A leading `www.` is ignored
 * on both sides.
 */
export function isSameSiteReferrer(referrer: string | null | undefined, domain: string): boolean {
  if (!referrer || referrer === '-') return false;
  let host: string;
  try {
    host = new URL(referrer).hostname.toLowerCase();
  } catch {
    return false;
  }
  const d = domain.toLowerCase().replace(/^www\./, '');
  const h = host.replace(/^www\./, '');
  return h === d || h.endsWith('.' + d);
}

/** Extensions that indicate static asset requests (images, scripts, styles, fonts). */
const STATIC_ASSET_RE = /\.(css|js|mjs|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot)(\?|$)/i;
/** Sub-resources a browser only ever fetches while rendering one of the site's own pages. */
const SUBRESOURCE_RE = /\.(css|js|mjs|woff2?|ttf|eot)(\?|$)/i;
/** Share of a UA string's IPs that must be single-request for the pool test. */
const POOL_SINGLE_SHARE = 0.9;
/** The crawl-policy file. No browser requests it on its own; see detectSpoofedBrowsers. */
export const ROBOTS_TXT_RE = /^\/robots\.txt(\?|$)/i;
/**
 * A Referer that is a bare origin with no path (`https://example.com`). A browser
 * serializes an origin-only referrer with a trailing slash (`https://example.com/`),
 * so the slashless form only comes from code that set the header by hand; see
 * detectSpoofedBrowsers.
 */
export const BARE_ORIGIN_REFERRER_RE = /^https?:\/\/[^/]+$/i;
/**
 * A Referer on a Google, Bing, or DuckDuckGo search host that carries anything
 * past the origin (`https://www.google.com/search?q=example.com`). All three
 * serve their result pages with an origin-only referrer policy, and browsers
 * default to the same for cross-origin navigations, so a real click-through
 * arrives as `https://www.google.com/` and a path or query only comes from
 * code that set the header by hand. Limited to the bare and `www.` hosts
 * (plus `cn.bing.com`): other subdomains are different products, and engines
 * whose click-through redirectors do pass a full URL (Baidu, Yandex, Yahoo)
 * are left out. See detectSpoofedBrowsers.
 */
export const SEARCH_ENGINE_PATH_REFERRER_RE =
  /^https?:\/\/(?:(?:www\.)?google\.(?:[a-z]{2,3}|com?\.[a-z]{2})|(?:www\.|cn\.)?bing\.com|(?:www\.)?duckduckgo\.com)(?::\d+)?\/\S/i;

/**
 * Build per-IP session profiles from access log entries.
 *
 * For each IP, determines whether the session includes static asset fetches
 * (CSS, JS, images, fonts) and self-site referrers (referrers pointing to
 * the same domain). Both are strong indicators of a real browser session.
 *
 * Pass the result into `SessionOptions.sessionProfiles` to suppress
 * false-positive "Cursor (suspected)" labels during high-traffic periods.
 */
export function buildSessionProfiles(
  entries: ClassifiedEntry[],
  domain: string,
): Map<string, SessionProfile> {
  const profiles = new Map<string, SessionProfile>();

  for (const { entry } of entries) {
    let profile = profiles.get(entry.ip);
    if (!profile) {
      profile = { hasStaticAssets: false, hasSelfReferrer: false };
      profiles.set(entry.ip, profile);
    }

    if (!profile.hasStaticAssets && STATIC_ASSET_RE.test(entry.path)) {
      profile.hasStaticAssets = true;
    }

    if (!profile.hasSelfReferrer && isSameSiteReferrer(entry.referrer, domain)) {
      profile.hasSelfReferrer = true;
    }
  }

  return profiles;
}

/**
 * Build agent seeds from signal entries, grouped by domain.
 *
 * Returns Map<domain, Map<"ip|||ua", AgentSeed>>
 * earliestTs/latestTs define the initial window from signal data;
 * the reclassification step expands these as access entries match.
 */
export function buildAgentSeeds(
  signalEntries: SignalEntry[],
  classifySignalEntry: (entry: SignalEntry) => SignalClassifyResult,
): Map<string, Map<string, AgentSeed>> {
  const byDomain = new Map<string, Map<string, AgentSeed>>();

  for (const entry of signalEntries) {
    const cls = classifySignalEntry(entry);
    // Agents seed agent sessions; non-agent results that still identify the
    // client (e.g. spoofed-browser) seed sessions in their own category.
    if (!cls.isAgent && !cls.category) continue;
    const category = cls.isAgent ? CATEGORY_AGENT : cls.category!;

    const ua = entry.headers?.['User-Agent'] || '';
    const ts = entry.timestamp;

    if (!byDomain.has(entry.domain)) byDomain.set(entry.domain, new Map());
    const seeds = byDomain.get(entry.domain)!;
    const key = `${entry.ip}|||${ua}`;

    if (!seeds.has(key)) {
      seeds.set(key, {
        name: cls.name ?? UNIDENTIFIED_AGENT,
        company: cls.company ?? null,
        earliestTs: ts,
        latestTs: ts,
        category,
      });
    } else {
      const seed = seeds.get(key)!;
      seed.earliestTs = Math.min(seed.earliestTs, ts);
      seed.latestTs = Math.max(seed.latestTs, ts);
    }
  }

  return byDomain;
}

/**
 * Reclassify access log entries using agent signal seeds.
 *
 * For each access entry whose (IP, UA) matches a seed: if its timestamp falls
 * within windowSeconds of the seed's current window [earliestTs, latestTs],
 * reclassify to the seed's category ("agent" unless the seed says otherwise)
 * and expand the window.
 *
 * Returns array of ClassifiedEntry.
 */
export function reclassifyEntries(
  rawEntries: LogEntry[],
  domainSeeds: Map<string, AgentSeed> | null,
  classifyFn: (userAgent: string) => ClassifyResult,
  options?: SessionOptions,
): ClassifiedEntry[] {
  const windowSeconds = options?.windowSeconds ?? DEFAULT_WINDOW_SECONDS;
  const result: ClassifiedEntry[] = [];

  for (const entry of rawEntries) {
    const baseClassification = classifyFn(entry.userAgent);

    if (!domainSeeds) {
      result.push({ entry, classification: baseClassification });
      continue;
    }

    const key = `${entry.ip}|||${entry.userAgent}`;
    const seed = domainSeeds.get(key);

    if (seed) {
      const ts = entry.timestamp;
      if (ts >= seed.earliestTs - windowSeconds && ts <= seed.latestTs + windowSeconds) {
        // Match: expand window and reclassify
        seed.earliestTs = Math.min(seed.earliestTs, ts);
        seed.latestTs = Math.max(seed.latestTs, ts);
        result.push({
          entry,
          classification: {
            category: seed.category ?? CATEGORY_AGENT,
            botName: seed.name,
            botCompany: seed.company,
          },
        });
        continue;
      }
    }

    result.push({ entry, classification: baseClassification });
  }

  return result;
}

/**
 * Detect proxy-based agent fetches via duplicate-request heuristic,
 * collapse duplicate pairs to a single agent request, and assign
 * confidence levels based on corroborating signals.
 *
 * Heuristic: when the same path is requested with the same User-Agent
 * from different IPs within a short window, it likely indicates a
 * proxy-based coding agent rather than organic traffic.
 *
 * The proxy agent identity (default: Cursor/Anysphere) is configurable
 * via options.proxyAgent.
 *
 * Confidence levels:
 * - proxyAgent.name: duplicate-request pattern AND signal data corroborate
 * - proxyAgent.suspectedName: duplicate-request pattern only, no signal data
 *
 * Collapse: for each pair, only ONE entry is classified as the agent.
 * The other is marked with proxyDuplicate=true so the aggregator skips it.
 */
export function detectDuplicateRequestAgents(
  classifiedEntries: ClassifiedEntry[],
  options?: SessionOptions,
): ClassifiedEntry[] {
  const proxyWindowSeconds = options?.proxyWindowSeconds ?? DEFAULT_PROXY_WINDOW_SECONDS;
  const proxyAgent = options?.proxyAgent ?? DEFAULT_PROXY_AGENT;
  const proxyBotNames = new Set([UNIDENTIFIED_AGENT, proxyAgent.name, proxyAgent.suspectedName]);
  const sessionProfiles = options?.sessionProfiles;

  // Group ALL entries by (path, userAgent)
  const groups = new Map<string, number[]>();

  for (let i = 0; i < classifiedEntries.length; i++) {
    const { entry, classification } = classifiedEntries[i];
    // Skip entries already identified as known non-proxy agents or bots
    const cat = classification.category;
    if (cat !== CATEGORY_HUMAN && cat !== CATEGORY_AGENT) continue;
    // Skip known non-proxy agents (Claude Code, GitHub Copilot, etc.)
    if (
      cat === CATEGORY_AGENT &&
      classification.botName &&
      !proxyBotNames.has(classification.botName)
    ) {
      continue;
    }

    const key = `${entry.path}|||${entry.userAgent}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(i);
  }

  // Find duplicate-request pairs: different IPs within the window
  const pairs: Array<[number, number]> = [];

  for (const indices of groups.values()) {
    if (indices.length < 2) continue;

    const withTs = indices.map((i) => ({
      idx: i,
      ts: classifiedEntries[i].entry.timestamp,
    }));
    withTs.sort((a, b) => a.ts - b.ts);

    const used = new Set<number>();
    for (let i = 0; i < withTs.length; i++) {
      if (used.has(withTs[i].idx)) continue;
      for (let j = i + 1; j < withTs.length; j++) {
        if (used.has(withTs[j].idx)) continue;
        if (withTs[j].ts - withTs[i].ts > proxyWindowSeconds) break;
        const ipA = classifiedEntries[withTs[i].idx].entry.ip;
        const ipB = classifiedEntries[withTs[j].idx].entry.ip;
        if (ipA !== ipB) {
          pairs.push([withTs[i].idx, withTs[j].idx]);
          used.add(withTs[i].idx);
          used.add(withTs[j].idx);
          break;
        }
      }
    }
  }

  if (pairs.length === 0) return classifiedEntries;

  const result = classifiedEntries.map((item) => ({ ...item }));

  for (const [idxA, idxB] of pairs) {
    const clsA = result[idxA].classification;
    const clsB = result[idxB].classification;
    const nameA = clsA.category === CATEGORY_AGENT ? clsA.botName : null;
    const nameB = clsB.category === CATEGORY_AGENT ? clsB.botName : null;

    let agentName: string;
    let agentCompany: string | null;
    let primaryIdx: number;
    let duplicateIdx: number;

    if (nameA && nameA !== UNIDENTIFIED_AGENT) {
      agentName = nameA;
      agentCompany = clsA.botCompany;
      primaryIdx = idxA;
      duplicateIdx = idxB;
    } else if (nameB && nameB !== UNIDENTIFIED_AGENT) {
      agentName = nameB;
      agentCompany = clsB.botCompany;
      primaryIdx = idxB;
      duplicateIdx = idxA;
    } else if (nameA === UNIDENTIFIED_AGENT || nameB === UNIDENTIFIED_AGENT) {
      // Signal data exists + duplicate-request pattern = confirmed proxy agent
      agentName = proxyAgent.name;
      agentCompany = proxyAgent.company;
      primaryIdx = nameA ? idxA : idxB;
      duplicateIdx = nameA ? idxB : idxA;
    } else {
      // No signal data; heuristic only = suspected.
      // Session-aware gate: if both IPs show real-browser behavior (static
      // asset fetches AND self-site referrers), this pair is likely
      // coincidental concurrent human access, not a proxy-based agent.
      if (sessionProfiles) {
        const profA = sessionProfiles.get(result[idxA].entry.ip);
        const profB = sessionProfiles.get(result[idxB].entry.ip);
        if (
          profA?.hasStaticAssets &&
          profA?.hasSelfReferrer &&
          profB?.hasStaticAssets &&
          profB?.hasSelfReferrer
        ) {
          continue;
        }
      }
      agentName = proxyAgent.suspectedName;
      agentCompany = proxyAgent.company;
      primaryIdx = idxA;
      duplicateIdx = idxB;
    }

    result[primaryIdx] = {
      entry: result[primaryIdx].entry,
      classification: {
        category: CATEGORY_AGENT,
        botName: agentName,
        botCompany: agentCompany,
      },
    };

    result[duplicateIdx] = {
      entry: result[duplicateIdx].entry,
      classification: {
        ...result[duplicateIdx].classification,
        proxyDuplicate: true,
      },
    };
  }

  return result;
}

/**
 * Cross-reference programmatic client IPs with agent signal IPs on the same domain.
 *
 * If a programmatic entry (e.g., python-httpx, undici, curl) comes from the same
 * IP as an agent signal on this domain within `windowSeconds` (default 15
 * minutes), the programmatic traffic is attributed to that agent and upgraded
 * from "programmatic" to "agent". Any agent signal counts as an anchor here,
 * including heuristic-only and "unidentified" results; named agents are
 * preferred over "unidentified" when both are in range.
 *
 * Shared-IP safety: only `programmatic` entries are touched, never human
 * browser traffic, and the window keeps a day's worth of unrelated activity
 * from one address from being attributed to an agent that ran hours earlier.
 * Pass `windowSeconds: Infinity` for the pre-0.4 unbounded behaviour.
 *
 * See also `crossReferenceAgentIps`, which uses only self-identifying agents
 * as anchors but correlates across domains and user agents.
 * Run this after reclassifyEntries and detectDuplicateRequestAgents.
 */
export function crossReferenceSignalIps(
  classifiedEntries: ClassifiedEntry[],
  signalEntries: SignalEntry[],
  domain: string,
  classifySignalEntry: (entry: SignalEntry) => SignalClassifyResult,
  options?: IpCorrelationOptions,
): ClassifiedEntry[] {
  const windowSeconds = options?.windowSeconds ?? DEFAULT_AGENT_IP_WINDOW_SECONDS;

  // IP -> agent signal anchors on this domain
  const anchors = new Map<string, Array<{ ts: number; name: string; company: string | null }>>();
  for (const entry of signalEntries) {
    if (entry.domain !== domain) continue;
    const cls = classifySignalEntry(entry);
    if (!cls.isAgent) continue;
    if (!anchors.has(entry.ip)) anchors.set(entry.ip, []);
    anchors.get(entry.ip)!.push({
      ts: entry.timestamp,
      name: cls.name ?? UNIDENTIFIED_AGENT,
      company: cls.company ?? null,
    });
  }
  if (anchors.size === 0) return classifiedEntries;

  return classifiedEntries.map((item) => {
    if (item.classification.category !== CATEGORY_PROGRAMMATIC) return item;
    const list = anchors.get(item.entry.ip);
    if (!list) return item;
    const ts = item.entry.timestamp;
    let best: { ts: number; name: string; company: string | null } | null = null;
    for (const a of list) {
      if (Math.abs(a.ts - ts) > windowSeconds) continue;
      if (!best) {
        best = a;
        continue;
      }
      // Prefer named agents over "unidentified"; among equals, prefer the nearest.
      const bestNamed = best.name !== UNIDENTIFIED_AGENT;
      const aNamed = a.name !== UNIDENTIFIED_AGENT;
      if (aNamed && !bestNamed) best = a;
      else if (aNamed === bestNamed && Math.abs(a.ts - ts) < Math.abs(best.ts - ts)) best = a;
    }
    if (!best) return item;
    return {
      entry: item.entry,
      classification: { category: CATEGORY_AGENT, botName: best.name, botCompany: best.company },
    };
  });
}

/**
 * Cross-reference programmatic requests with self-identifying agent activity
 * from the same IP, across user agents and across domains.
 *
 * Coding agents routinely drop to a shell and run curl (or another HTTP
 * client) moments after fetching with their own self-identifying tool. Those
 * requests arrive as `programmatic` and are invisible to header heuristics.
 * If a self-identifying agent (a signal entry or an access-log entry with a
 * named vendor) was active from the same IP within `windowSeconds`, the
 * programmatic request is attributed to that agent.
 *
 * Shared-IP safety: this only ever touches `programmatic` entries. Human
 * browser traffic is never reclassified on IP evidence. Keep the window short;
 * observed gaps between an agent's fetch-tool request and its shell request
 * are seconds to a few minutes.
 */
export function crossReferenceAgentIps(
  classifiedEntries: ClassifiedEntry[],
  signalEntries: SignalEntry[],
  classifySignalEntry: (entry: SignalEntry) => SignalClassifyResult,
  options?: IpCorrelationOptions,
): ClassifiedEntry[] {
  const windowSeconds = options?.windowSeconds ?? DEFAULT_AGENT_IP_WINDOW_SECONDS;

  // Anchors: self-identifying agents only (named, with a vendor). Heuristic
  // and "unidentified" results are not strong enough to spread across UAs.
  const anchors = new Map<string, Array<{ ts: number; name: string; company: string | null }>>();
  const addAnchor = (ip: string, ts: number, name: string, company: string | null) => {
    if (!anchors.has(ip)) anchors.set(ip, []);
    anchors.get(ip)!.push({ ts, name, company });
  };

  for (const entry of signalEntries) {
    const cls = classifySignalEntry(entry);
    if (!cls.isAgent || !cls.name || cls.name === UNIDENTIFIED_AGENT || !cls.company) continue;
    addAnchor(entry.ip, entry.timestamp, cls.name, cls.company);
  }
  for (const { entry, classification } of classifiedEntries) {
    if (classification.category !== CATEGORY_AGENT || classification.proxyDuplicate) continue;
    if (!classification.botName || !classification.botCompany) continue;
    addAnchor(entry.ip, entry.timestamp, classification.botName, classification.botCompany);
  }
  if (anchors.size === 0) return classifiedEntries;
  for (const list of anchors.values()) list.sort((a, b) => a.ts - b.ts);

  return classifiedEntries.map((item) => {
    if (item.classification.category !== CATEGORY_PROGRAMMATIC) return item;
    const list = anchors.get(item.entry.ip);
    if (!list) return item;
    const ts = item.entry.timestamp;
    let best: { ts: number; name: string; company: string | null } | null = null;
    for (const a of list) {
      if (a.ts > ts + windowSeconds) break;
      if (a.ts < ts - windowSeconds) continue;
      if (!best || Math.abs(a.ts - ts) < Math.abs(best.ts - ts)) best = a;
    }
    if (!best) return item;
    return {
      entry: item.entry,
      classification: { category: CATEGORY_AGENT, botName: best.name, botCompany: best.company },
    };
  });
}

/** Default window for crossReferenceAgentIps (15 minutes). */
export const DEFAULT_AGENT_IP_WINDOW_SECONDS = 900;

/** Default staleness thresholds (major versions behind the reference) per browser family. */
export const DEFAULT_STALE_MAJORS: Record<BrowserFamily, number> = {
  chrome: 15,
  edge: 15,
  firefox: 15,
  safari: 3,
  ios: 3,
};

/**
 * Dated lower bound on the per-family version reference used by
 * detectSpoofedBrowsers. A small site often has no asset-loading session of a
 * given browser family in a week of logs, or only an old one, which leaves that
 * family's reference missing or dragged down and lets a stale pool of that
 * family through. The floor says "as of `asOf`, at least this major exists",
 * and the computed reference becomes max(observed, floor). It applies only when
 * the newest timestamp in the entries is at or past `asOf`, so reprocessing
 * older logs is still judged by the versions that were current then.
 *
 * MAINTENANCE: this is a calendar-dependent constant. Each family's value is
 * set a few majors behind the versions current at `asOf` so it can only be too
 * low, never too high; too low merely makes the test less aggressive on sites
 * with no observed reference, since observed references win when higher.
 * Re-check it at every pattern audit (compare against the newest majors among
 * asset-loading sessions on the largest site) and bump `majors` and `asOf`
 * together, keeping the test constants in test/ip-dossier.test.ts current
 * enough to clear it. Set from the November 2026 audit, where asset-loading
 * sessions reached Chrome 158, Edge 157, Firefox 160, Safari 27, and iOS 27.
 */
export const DEFAULT_REFERENCE_FLOOR: ReferenceFloor = {
  asOf: '2026-11-01',
  majors: { chrome: 150, edge: 150, firefox: 150, safari: 26, ios: 26 },
};

/** Families that share one version line: Edge tracks Chromium's major, iOS Safari tracks desktop Safari's. */
const SIBLING_FAMILIES: Array<[BrowserFamily, BrowserFamily]> = [
  ['chrome', 'edge'],
  ['safari', 'ios'],
];

function floorAsOfEpoch(asOf: string | number): number {
  return typeof asOf === 'number' ? asOf : Math.floor(Date.parse(asOf) / 1000);
}

/**
 * Parse the browser family and major version from a browser-shaped user agent.
 * Returns null for non-browser UAs (bots, libraries, embedded apps with product tokens).
 */
export function parseBrowserVersion(
  userAgent: string,
): { family: BrowserFamily; major: number } | null {
  if (!userAgent.startsWith('Mozilla/5.0 (')) return null;
  if (/bot|crawl|spider|compatible;|Headless|Electron|Code\//i.test(userAgent)) return null;
  let m: RegExpMatchArray | null;
  if ((m = userAgent.match(/(?:iPhone|CPU) OS (\d+)_/)))
    return { family: 'ios', major: Number(m[1]) };
  if ((m = userAgent.match(/Edg\/(\d+)/))) return { family: 'edge', major: Number(m[1]) };
  if ((m = userAgent.match(/(?:Chrome|CriOS)\/(\d+)/)))
    return { family: 'chrome', major: Number(m[1]) };
  if ((m = userAgent.match(/Firefox\/(\d+)/))) return { family: 'firefox', major: Number(m[1]) };
  if ((m = userAgent.match(/Version\/(\d+)[\d.]* .*Safari\//)))
    return { family: 'safari', major: Number(m[1]) };
  return null;
}

/**
 * Demote human-category traffic that wears a browser user agent but does not
 * behave like a browser, to the `spoofed-browser` category.
 *
 * An IP+UA pair is demoted only when ALL of the following hold:
 *  - the UA parses as a mainstream browser (see parseBrowserVersion)
 *  - the pair made at least `minRequests` requests (default 2)
 *  - the pair never fetched a static asset and never sent a same-site referrer
 *  - the browser version is stale: at least `staleMajors[family]` majors behind
 *    the newest version of that family seen among pairs that DID load assets
 *    (or behind `referenceMajors[family]` when supplied). Sibling families
 *    share a reference (Edge with Chrome, iOS with Safari), and when the log
 *    window is at or past `DEFAULT_REFERENCE_FLOOR.asOf` the reference is at
 *    least the floor, so a site with no asset-loading session of a family in
 *    the window can still judge that family. The floor is a dated constant
 *    that needs bumping at each audit; see its doc comment.
 *
 * A second, independent trigger (`robotsFetchers`, default on): a browser-UA
 * pair that requested `/robots.txt` and never loaded a static asset. No browser
 * fetches the crawl-policy file on its own, and a person who types the URL in
 * also renders pages, which loads assets. Referrers, request count, and browser
 * version are ignored here: in October 2026 logs this caught datacenter crawlers
 * on current Chrome builds that faked same-site referrers on every request, and
 * three distributed robots.txt surveys rotating one frozen browser UA across
 * dozens of IPs. 355 of 374 such pairs had no asset load; the 19 that did were
 * real sessions in which someone also opened robots.txt.
 *
 * A third trigger (`uaPools`, default on) relaxes the request-count minimum
 * for a UA string that a proxy pool spreads one request per address. In
 * November 2026 logs, 23 frozen early-2024 browser strings made 2,542 page
 * requests from 2,537 residential IPs, one each, with no asset load and a
 * Referer on 99.6% of them pointing at a page that links to the target. Agent
 * fetchers share the one-request-per-IP shape (ExaUser, ChatGPT-User, Claude
 * Code all do) but not the rest: their UAs track a current runtime, and they
 * are handed URLs rather than following links, so they send no Referer
 * (0 of 568 agent requests that week; 11% for ChatGPT-User). A UA is a pool
 * UA when it parses as a browser, is stale by the same threshold as the pair
 * test, appears from at least `poolMinIps` addresses of which 90% or more are
 * single-request (or already demoted by the pair tests above), and never
 * loaded an asset from any of them. Every pair wearing it is then demoted,
 * same-site referrers included (the pool reports them). The detector runs per
 * site, and a pool spread over many small sites leaves only a few addresses
 * per UA on each, so the default `poolMinIps` is 5: five independent addresses
 * on one stale string with no asset load from any of them is stronger evidence
 * than the two requests the pair test accepts from one address. In the audit
 * week a threshold of 20 reached 37% of the pool's requests, 10 reached 71%,
 * 5 reached 83%, and every group down to 3 addresses was visibly the same
 * crawler. `poolReferrerShare` (default 0) can additionally require a Referer
 * on that share of the pool's requests; the original pool sent one on 99.6%,
 * but a mid-November 2026 pool on Tencent Cloud addresses (one frozen iOS 13
 * string, 743 requests from 347 addresses) sent none at all on most sites,
 * and the agent fetchers the requirement was meant to spare are already kept
 * out by their current browser versions.
 *
 * A fifth trigger (`bareOriginReferrers`, default on): a browser-UA pair that
 * sent a Referer consisting of a bare origin with no path
 * (`https://example.com`, see BARE_ORIGIN_REFERRER_RE) and never loaded an
 * asset. Browsers serialize an origin-only referrer with a trailing slash, so
 * the slashless form only comes from code that set the header by hand. In
 * November 2026 logs 1,188 pairs sent one, 1,138 of them single-request,
 * fetching probe paths and pages that returned 404 from residential addresses
 * under current Chrome and Firefox strings the version test cannot reach; 16
 * pairs had also loaded an asset and all of them were self-identifying bots.
 *
 * A sixth trigger (`searchEnginePathReferrers`, default on): a browser-UA pair
 * that sent a Google, Bing, or DuckDuckGo search Referer with a path or query
 * (see SEARCH_ENGINE_PATH_REFERRER_RE) and never loaded an asset. Those
 * engines send the origin alone, so the longer form is hand-written. In late
 * November 2026 logs it was a secrets scanner rotating browser strings across
 * Cloudflare addresses with `https://www.google.com/search?q=<the site's own
 * hostname>` on requests for `/.env`, `/.git/HEAD`, and `/config.yaml`, and
 * single page fetches under Firefox 53 and 54 strings with
 * `https://www.google.com/goto?gsessionid=...`. Of the 70 browser-UA pairs
 * that sent one, a single pair had an asset request, and it belonged to the
 * same scanner.
 *
 * A seventh trigger (`assetlessCrawls`, default on): a browser-UA pair that
 * requested at least `crawlMinPaths` distinct paths (default 15) without ever
 * loading an asset or sending a same-site referrer. The version test cannot
 * reach a crawler that keeps its browser string recent, and a crawler run from
 * a handful of fixed addresses is not a pool. In early December 2026 logs one
 * such crawler on an X11 Chrome/154 string (four majors behind current) made
 * 340 requests from six dedicated-server addresses, polling the home page
 * several times a day and walking a whole site at a page every two to three
 * seconds, with no referrer and no robots.txt fetch. Distinct paths are
 * counted, not requests, so a returning visitor or a feed reader reloading one
 * URL with a warm cache never qualifies, and a reader clicking through many
 * pages with cached assets sends same-site referrers and is exempt.
 *
 * A fourth trigger (`externalAssetReferrers`, default on): a browser-UA pair
 * that fetched a stylesheet, script, or font with an off-site referrer. A
 * browser's sub-resource requests carry the embedding page as referrer, never
 * the site the visitor arrived from, so this only comes from automation that
 * renders pages (it does load assets) while replaying one fixed fake referrer
 * on every request. Images are excluded because hotlinking produces exactly
 * that shape legitimately. The giveaway proves the referrer value fake for
 * that UA string, so every pair on the site wearing the same UA that sent the
 * same exact referrer URL is demoted with it: in November 2026 one Chrome/146
 * string replayed `https://www.aocr.org/` from 193 addresses, 9 of which
 * rendered pages and gave it away while the rest fetched one page and one
 * image each. No legitimate (UA, referrer) group in that week contained a
 * giveaway pair, including the google.com groups.
 *
 * Shared-IP safety: the key is IP+UA, not IP; single-request pairs are never
 * touched by the version test alone (a returning visitor with cached assets
 * looks the same as a single hit); the pool test needs the same UA string to
 * recur across many addresses with no asset load from any of them; and the
 * version tests keep carrier-grade NAT safe, since current browser versions
 * can never be demoted by them.
 */
export function detectSpoofedBrowsers(
  classifiedEntries: ClassifiedEntry[],
  domain: string,
  options?: SpoofedBrowserOptions,
): ClassifiedEntry[] {
  const minRequests = options?.minRequests ?? 2;
  const staleMajors = { ...DEFAULT_STALE_MAJORS, ...options?.staleMajors };
  const robotsFetchers = options?.robotsFetchers ?? true;
  const uaPools = options?.uaPools ?? true;
  const poolMinIps = options?.poolMinIps ?? 5;
  const poolReferrerShare = options?.poolReferrerShare ?? 0;
  const externalAssetReferrers = options?.externalAssetReferrers ?? true;
  const bareOriginReferrers = options?.bareOriginReferrers ?? true;
  const searchEnginePathReferrers = options?.searchEnginePathReferrers ?? true;
  const assetlessCrawls = options?.assetlessCrawls ?? true;
  const crawlMinPaths = options?.crawlMinPaths ?? 15;

  type Pair = {
    ua: string;
    n: number;
    assets: boolean;
    selfRef: boolean;
    robots: boolean;
    /** Sent a Referer that is a bare origin with no path. */
    bareRef: boolean;
    /** Sent a search-engine Referer that carries a path or query. */
    searchPathRef: boolean;
    /** Distinct paths this pair requested. */
    paths: Set<string>;
    /** Exact off-site referrer URLs this pair sent on a stylesheet, script, or font request. */
    fakeRefs: Set<string>;
    /** Exact off-site referrer URLs this pair sent on any request. */
    offsiteRefs: Set<string>;
    parsed: ReturnType<typeof parseBrowserVersion>;
  };
  const pairs = new Map<string, Pair>();
  /** Newest timestamp in the entries, for the dated reference floor. */
  let newest = -Infinity;
  /** Per UA string: requests, requests with any referrer, and whether any pair loaded an asset. */
  type Pool = { n: number; referred: number; assets: boolean; keys: string[] };
  const pools = new Map<string, Pool>();
  for (const { entry } of classifiedEntries) {
    if (entry.timestamp > newest) newest = entry.timestamp;
    const key = `${entry.ip}|||${entry.userAgent}`;
    let p = pairs.get(key);
    if (!p) {
      p = {
        ua: entry.userAgent,
        n: 0,
        assets: false,
        selfRef: false,
        robots: false,
        bareRef: false,
        searchPathRef: false,
        paths: new Set(),
        fakeRefs: new Set(),
        offsiteRefs: new Set(),
        parsed: parseBrowserVersion(entry.userAgent),
      };
      pairs.set(key, p);
      if (p.parsed) {
        let pool = pools.get(entry.userAgent);
        if (!pool) {
          pool = { n: 0, referred: 0, assets: false, keys: [] };
          pools.set(entry.userAgent, pool);
        }
        pool.keys.push(key);
      }
    }
    p.n++;
    p.paths.add(entry.path);
    const isAsset = STATIC_ASSET_RE.test(entry.path);
    if (isAsset) p.assets = true;
    const selfRef = isSameSiteReferrer(entry.referrer, domain);
    if (selfRef) p.selfRef = true;
    if (ROBOTS_TXT_RE.test(entry.path)) p.robots = true;
    if (entry.referrer && BARE_ORIGIN_REFERRER_RE.test(entry.referrer)) p.bareRef = true;
    if (entry.referrer && SEARCH_ENGINE_PATH_REFERRER_RE.test(entry.referrer))
      p.searchPathRef = true;
    if (entry.referrer && !selfRef && p.parsed) {
      p.offsiteRefs.add(entry.referrer);
      if (SUBRESOURCE_RE.test(entry.path)) p.fakeRefs.add(entry.referrer);
    }
    const pool = p.parsed ? pools.get(entry.userAgent) : undefined;
    if (pool) {
      pool.n++;
      if (entry.referrer) pool.referred++;
      if (isAsset) pool.assets = true;
    }
  }

  // Reference: newest major per family among pairs that behave like browsers,
  // shared between sibling families and raised to the dated floor.
  const reference: Partial<Record<BrowserFamily, number>> = { ...options?.referenceMajors };
  if (!options?.referenceMajors) {
    for (const p of pairs.values()) {
      if (!p.parsed || !p.assets) continue;
      const cur = reference[p.parsed.family];
      if (cur === undefined || p.parsed.major > cur) reference[p.parsed.family] = p.parsed.major;
    }
    for (const [a, b] of SIBLING_FAMILIES) {
      const shared = Math.max(reference[a] ?? -1, reference[b] ?? -1);
      if (shared >= 0) {
        reference[a] = shared;
        reference[b] = shared;
      }
    }
    const floor =
      options?.referenceFloor === undefined ? DEFAULT_REFERENCE_FLOOR : options.referenceFloor;
    if (floor && newest >= floorAsOfEpoch(floor.asOf)) {
      for (const family of Object.keys(floor.majors) as BrowserFamily[]) {
        const major = floor.majors[family];
        if (major !== undefined && major > (reference[family] ?? -1)) reference[family] = major;
      }
    }
  }

  const isStale = (parsed: NonNullable<Pair['parsed']>): boolean => {
    const ref = reference[parsed.family];
    return ref !== undefined && parsed.major <= ref - staleMajors[parsed.family];
  };

  // Referrer URLs proven fake by a sub-resource fetch, per UA string. Any pair
  // wearing the same UA that sent the same exact referrer is the same automation.
  const provenFake = new Map<string, Set<string>>();
  if (externalAssetReferrers) {
    for (const p of pairs.values()) {
      if (p.fakeRefs.size === 0) continue;
      let set = provenFake.get(p.ua);
      if (!set) {
        set = new Set();
        provenFake.set(p.ua, set);
      }
      for (const r of p.fakeRefs) set.add(r);
    }
  }
  const sentProvenFake = (p: Pair): boolean => {
    const set = provenFake.get(p.ua);
    if (!set) return false;
    for (const r of p.offsiteRefs) if (set.has(r)) return true;
    return false;
  };

  const demote = new Set<string>();
  for (const [key, p] of pairs) {
    if (!p.parsed) continue;
    if (externalAssetReferrers && (p.fakeRefs.size > 0 || sentProvenFake(p))) {
      demote.add(key);
      continue;
    }
    if (p.assets) continue;
    if (robotsFetchers && p.robots) {
      demote.add(key);
      continue;
    }
    if (bareOriginReferrers && p.bareRef) {
      demote.add(key);
      continue;
    }
    if (searchEnginePathReferrers && p.searchPathRef) {
      demote.add(key);
      continue;
    }
    if (p.n < minRequests || p.selfRef) continue;
    if (isStale(p.parsed) || (assetlessCrawls && p.paths.size >= crawlMinPaths)) demote.add(key);
  }

  if (uaPools) {
    for (const [ua, pool] of pools) {
      if (pool.assets || pool.keys.length < poolMinIps) continue;
      if (pool.referred < poolReferrerShare * pool.n) continue;
      const single = pool.keys.filter((k) => pairs.get(k)!.n < minRequests || demote.has(k)).length;
      if (single < POOL_SINGLE_SHARE * pool.keys.length) continue;
      const parsed = parseBrowserVersion(ua);
      if (!parsed || !isStale(parsed)) continue;
      for (const k of pool.keys) demote.add(k);
    }
  }
  if (demote.size === 0) return classifiedEntries;

  return classifiedEntries.map((item) => {
    if (item.classification.category !== CATEGORY_HUMAN) return item;
    if (!demote.has(`${item.entry.ip}|||${item.entry.userAgent}`)) return item;
    return {
      entry: item.entry,
      classification: {
        category: CATEGORY_SPOOFED_BROWSER,
        botName: SPOOFED_BROWSER_NAME,
        botCompany: null,
      },
    };
  });
}

/** True when `ts` is within `window` seconds of any value in the ascending list `sorted`. */
function nearAny(sorted: number[], ts: number, window: number): boolean {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < ts) lo = mid + 1;
    else hi = mid;
  }
  if (lo < sorted.length && sorted[lo] - ts <= window) return true;
  if (lo > 0 && ts - sorted[lo - 1] <= window) return true;
  return false;
}

/** True when some `count` consecutive values of the ascending list span at most `window` seconds. */
function hasBurst(sorted: number[], count: number, window: number): boolean {
  if (count <= 1) return sorted.length >= count;
  for (let i = count - 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - count + 1] <= window) return true;
  }
  return false;
}

/**
 * Demote traffic from IPs running a vulnerability scanner to the `scanner`
 * category.
 *
 * Scanners rotate through browser user agents and attach a fake referrer
 * (Reddit, Hacker News, Facebook, Google, t.co) to every request so the
 * traffic looks organic. Request by request it classifies as `human`. The
 * probes themselves (.env, .git, SSH keys, path traversal) are dropped by the
 * filter, but the rest of the session (existence checks, config-file guesses)
 * leaks into human stats and the fake referrers surface as referral sources.
 *
 * An IP is a scanner once it has sent a burst of at least `minProbes` probe
 * requests within `windowSeconds` of each other. A request is a probe when
 * `isProbeRequest` says so: a probe path answered with 4xx, a probe pattern in
 * the query string, or a method no browser sends (see `isProbeRequest`). Every
 * request from that IP within `windowSeconds` of one of its probes is then
 * relabelled, provided its category is one of `categories` (by default the
 * ones a scanner hides in: human, spoofed-browser, programmatic, unknown).
 *
 * Shared-IP safety: IP+UA pairs that ever navigated with a same-site referrer
 * are never touched (a scanner never navigates; a person behind the same NAT
 * clicking through the site does). Self-identifying bots, including
 * isbot-detected `other-bot`, and attributed agents are never touched. The
 * burst requirement keeps a crawler that checks `/wp-admin/` once per visit
 * from qualifying, and the window keeps a probe burst from relabelling
 * unrelated traffic from the same address hours later.
 *
 * Run this on the full (unfiltered) entries, before the filter is applied, so
 * the probes are visible to it.
 */
export function detectScanners(
  classifiedEntries: ClassifiedEntry[],
  domain: string,
  options?: ScannerOptions,
): ClassifiedEntry[] {
  const minProbes = options?.minProbes ?? DEFAULT_SCANNER_MIN_PROBES;
  const windowSeconds = options?.windowSeconds ?? DEFAULT_SCANNER_WINDOW_SECONDS;
  const patterns = options?.probePatterns ?? DEFAULT_PROBE_PATTERNS;
  const isProbe = options?.isProbe ?? ((entry: LogEntry) => isProbeRequest(entry, patterns));
  const categories = new Set(options?.categories ?? DEFAULT_SCANNER_CATEGORIES);

  const probeTs = new Map<string, number[]>();
  const navigated = new Set<string>();
  for (const { entry } of classifiedEntries) {
    if (isSameSiteReferrer(entry.referrer, domain)) {
      navigated.add(`${entry.ip}|||${entry.userAgent}`);
    }
    if (isProbe(entry)) {
      if (!probeTs.has(entry.ip)) probeTs.set(entry.ip, []);
      probeTs.get(entry.ip)!.push(entry.timestamp);
    }
  }

  const scanners = new Map<string, number[]>();
  for (const [ip, list] of probeTs) {
    list.sort((a, b) => a - b);
    if (hasBurst(list, minProbes, windowSeconds)) scanners.set(ip, list);
  }
  if (scanners.size === 0) return classifiedEntries;

  return classifiedEntries.map((item) => {
    if (!categories.has(item.classification.category)) return item;
    const probes = scanners.get(item.entry.ip);
    if (!probes) return item;
    if (navigated.has(`${item.entry.ip}|||${item.entry.userAgent}`)) return item;
    if (!nearAny(probes, item.entry.timestamp, windowSeconds)) return item;
    return {
      entry: item.entry,
      classification: {
        ...item.classification,
        category: CATEGORY_SCANNER,
        botName: SCANNER_NAME,
        botCompany: null,
      },
    };
  });
}
