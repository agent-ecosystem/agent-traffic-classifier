/** The canonical log entry shape. All downstream modules operate on this interface. */
export interface LogEntry {
  ip: string;
  timestamp: number; // Unix epoch seconds (UTC)
  method: string;
  path: string;
  status: number;
  size: number;
  referrer: string | null;
  userAgent: string;
}

/** Result of classifying a user-agent string. */
export interface ClassifyResult {
  category: string;
  botName: string | null;
  botCompany: string | null;
}

/** A log entry paired with its classification. */
export interface ClassifiedEntry {
  entry: LogEntry;
  classification: ClassifyResult & { proxyDuplicate?: boolean };
}

/** A signal entry captured from HTTP headers (e.g., via middleware, edge function, or PHP shim). */
export interface SignalEntry {
  ip: string;
  timestamp: number; // Unix epoch seconds (UTC)
  domain: string;
  headers: Record<string, string>;
  trigger?: string; // enables unidentified-agent inference when present
}

/** Result of classifying a signal entry. */
export interface SignalClassifyResult {
  isAgent: boolean;
  name?: string;
  company?: string | null;
  /**
   * Category to apply to matching access-log traffic when the entry is not an
   * agent but still identifies the client (e.g. `spoofed-browser`). Agents
   * always map to the `agent` category; leave unset for plain non-agent results.
   */
  category?: string;
}

/** IP intelligence result for a single IP address. */
export interface IpInfo {
  cloudProvider?: string; // e.g., "google", "aws", "cloudflare"
  country?: string; // ISO 3166-1 alpha-2: "CN", "US", etc.
}

/** Synchronous IP lookup function. Returned by the async adapter factories after initialization. */
export type IpLookup = (ip: string) => IpInfo;

/** A heuristic function for detecting agents from signal entry headers. */
export type SignalHeuristic = (entry: SignalEntry, ipInfo?: IpInfo) => SignalClassifyResult | null;

/** A bot entry in the bot database. */
export interface BotEntry {
  pattern: string;
  name: string;
  company: string;
  category: string;
}

/** The bot database shape (as loaded from bots.json). */
export interface BotDatabase {
  categories: Record<string, string>;
  bots: BotEntry[];
}

/** Options for createClassifier. */
export interface ClassifierOptions {
  bots?: BotEntry[];
  programmaticClients?: string[];
  exactProgrammaticClients?: string[];
}

/** Options for createFilter. */
export interface FilterOptions {
  skipExtensions?: RegExp;
  skipPaths?: string[];
  skipPrefixes?: string[];
  skipSubstrings?: string[];
  siteSkipPaths?: string[];
  /** Regex patterns matched against the raw path. Defaults to `DEFAULT_PROBE_PATTERNS` (vulnerability scanner probes). */
  skipPatterns?: RegExp[];
}

/** Options for createSignalClassifier. */
export interface SignalClassifierOptions {
  knownAgents?: Array<{ pattern: string; name: string; company: string }>;
  devTools?: string[];
  /**
   * User-agent classifier consulted before the header heuristics run. Self-identifying
   * coding agents (category `agent`) are treated as agents; self-identifying crawlers,
   * assistants, search bots, feed readers, etc. are never treated as agents, even when
   * they hit agent triggers such as llms.txt. Defaults to `createClassifier()`.
   * Pass `null` to disable.
   */
  botClassifier?: ((userAgent: string) => ClassifyResult) | null;
  agentTriggers?: Set<string>;
  heuristics?: SignalHeuristic[];
  ipLookup?: IpLookup;
}

/** Configuration for the proxy-based agent detected by duplicate-request heuristic. */
export interface ProxyAgentConfig {
  name: string;
  company: string | null;
  suspectedName: string;
}

/**
 * Per-IP session profile used to distinguish real browsers from agents.
 * Built from the full (unfiltered) access log entries for a site.
 */
export interface SessionProfile {
  hasStaticAssets: boolean;
  hasSelfReferrer: boolean;
}

/** Options for session functions. */
export interface SessionOptions {
  windowSeconds?: number;
  proxyWindowSeconds?: number;
  proxyAgent?: ProxyAgentConfig;
  /** Per-IP session profiles for suppressing false-positive duplicate-request detection. */
  sessionProfiles?: Map<string, SessionProfile>;
}

/** An agent seed built from signal entries, used for session attribution. */
export interface AgentSeed {
  name: string;
  company: string | null;
  earliestTs: number;
  latestTs: number;
  /** Category applied to matching entries. Defaults to `agent`. */
  category?: string;
}

/** Options for the IP cross-reference functions. */
export interface IpCorrelationOptions {
  /** Max seconds between a programmatic request and the agent activity it is attributed to. Default 900. */
  windowSeconds?: number;
}

/** @deprecated Use IpCorrelationOptions. */
export type CrossReferenceAgentIpsOptions = IpCorrelationOptions;

/** Options for detectSpoofedBrowsers. */
export interface SpoofedBrowserOptions {
  /** Minimum requests an IP+UA pair must have before it can be demoted. Default 2. Single hits always stay human. */
  minRequests?: number;
  /**
   * How many major versions behind the newest asset-loading session of the same
   * browser family a UA must be to count as stale. Defaults: chrome 15, edge 15,
   * firefox 15, safari 3, ios 3.
   */
  staleMajors?: Partial<Record<BrowserFamily, number>>;
  /**
   * Reference (newest plausible) major version per family. When omitted, computed
   * from the entries themselves: the newest major seen among pairs that loaded
   * static assets, shared between sibling families (Edge with Chrome, iOS with
   * Safari) and raised to `referenceFloor` when the log window is recent enough.
   * When supplied, used as-is: no borrowing, no floor. Families with no
   * reference are never demoted.
   */
  referenceMajors?: Partial<Record<BrowserFamily, number>>;
  /**
   * Dated lower bound for the computed reference, applied only to entries whose
   * newest timestamp is at or past `asOf` so that reprocessing old logs is never
   * judged by a later calendar. Defaults to `DEFAULT_REFERENCE_FLOOR`; pass
   * `false` to compute the reference from the entries alone. Ignored when
   * `referenceMajors` is supplied.
   */
  referenceFloor?: ReferenceFloor | false;
  /**
   * Also demote any browser-UA pair that requested `/robots.txt` and never
   * loaded a static asset, regardless of request count, referrers, or browser
   * version. Default true.
   */
  robotsFetchers?: boolean;
  /**
   * Relax the request-count minimum for a user-agent string that is spread one
   * request per IP across a proxy pool: when a stale browser UA appears from at
   * least `poolMinIps` addresses, nearly all single-request (or already demoted
   * by the per-pair tests), with no asset load from any of them, every pair
   * wearing that UA is demoted. Default true.
   */
  uaPools?: boolean;
  /** Distinct IPs a stale UA string needs before the pool test applies. Default 5. */
  poolMinIps?: number;
  /**
   * Share of a pool UA's requests that must carry a Referer before the pool
   * test applies. Default 0 (no requirement); 0.8 restores the 0.7.0 behavior.
   */
  poolReferrerShare?: number;
  /**
   * Also demote any browser-UA pair that fetched a stylesheet, script, or font
   * with an off-site referrer. A browser sends the embedding page as the
   * referrer of its sub-resources, never the site the visitor came from, so
   * this is only produced by automation replaying a fixed fake referrer. The
   * giveaway proves that referrer value fake for that UA string, so every pair
   * wearing the same UA that sent the same exact referrer URL is demoted too.
   * Default true.
   */
  externalAssetReferrers?: boolean;
  /**
   * Also demote any browser-UA pair that sent a Referer consisting of a bare
   * origin with no path (`https://example.com`) and never loaded a static
   * asset. Browsers serialize an origin-only referrer with a trailing slash;
   * the slashless form only comes from code that set the header by hand.
   * Default true.
   */
  bareOriginReferrers?: boolean;
  /**
   * Also demote any browser-UA pair that sent a Google, Bing, or DuckDuckGo
   * search Referer carrying a path or query
   * (`https://www.google.com/search?q=...`) and never loaded a static asset.
   * Those engines send an origin-only referrer (`https://www.google.com/`),
   * so the longer form only comes from code that set the header by hand.
   * Default true.
   */
  searchEnginePathReferrers?: boolean;
  /**
   * Also demote any browser-UA pair that requested at least `crawlMinPaths`
   * distinct paths, never loaded a static asset, and never sent a same-site
   * referrer, whatever its browser version. Default true.
   */
  assetlessCrawls?: boolean;
  /** Minimum distinct paths from one IP+UA pair for the `assetlessCrawls` trigger. Default 15. */
  crawlMinPaths?: number;
}

/** Options for detectScanners. */
export interface ScannerOptions {
  /** Minimum probe requests, within `windowSeconds` of each other, before an IP is treated as a scanner. Default 3. */
  minProbes?: number;
  /** Max seconds between a request and the nearest probe from the same IP for it to be demoted. Default 900. */
  windowSeconds?: number;
  /** Patterns that identify probe paths. Defaults to `DEFAULT_PROBE_PATTERNS`. */
  probePatterns?: RegExp[];
  /** Full override of the per-request probe test. Defaults to `isProbeRequest` with `probePatterns`. */
  isProbe?: (entry: LogEntry) => boolean;
  /** Categories eligible for demotion. Defaults to `DEFAULT_SCANNER_CATEGORIES`. */
  categories?: string[];
}

/** Browser families recognised by the spoofed-browser version test. */
export type BrowserFamily = 'chrome' | 'edge' | 'firefox' | 'safari' | 'ios';

/**
 * A dated lower bound on the newest browser major per family: "as of `asOf`,
 * at least this major exists". See DEFAULT_REFERENCE_FLOOR.
 */
export interface ReferenceFloor {
  /** ISO date (`YYYY-MM-DD`) or Unix epoch seconds from which the floor applies. */
  asOf: string | number;
  /** Lower bound per family. Families left out are not floored. */
  majors: Partial<Record<BrowserFamily, number>>;
}

/** Per-agent summary within a signal summary. */
export interface SignalAgentSummary {
  name: string;
  company: string | null;
  requests: number;
  uniqueIPs: number;
  byTrigger: Record<string, number>;
}

/** Summary of signal log data for a domain on a given date. */
export interface SignalSummary {
  totalSignals: number;
  byTrigger: Record<string, number>;
  identifiedAgents: SignalAgentSummary[];
}

/** Options for the aggregate function. */
export interface AggregateOptions {
  domain: string;
  tzOffsetMinutes?: number;
  shouldSkip?: (entry: LogEntry) => boolean;
  signalEntries?: SignalEntry[];
  classifySignalEntry?: (entry: SignalEntry) => SignalClassifyResult;
  getSignalSummary?: (
    signalEntries: SignalEntry[],
    dateKey: string,
    tzOffsetMinutes: number | null,
  ) => SignalSummary | null;
  normalizePath?: (rawPath: string) => { path: string; utmSource: string | null };
  topPathsLimit?: number;
  topPathsSkipCategories?: string[];
  topItemPathsLimit?: number;
  topReferrersLimit?: number;
}

/** A path entry in a daily summary. */
export interface PathStat {
  path: string;
  count: number;
  uniqueIPs: number;
}

/** A referrer entry in a daily summary. */
export interface ReferrerStat {
  referrer: string;
  count: number;
}

/** A bot breakdown entry in a daily summary. */
export interface BotStat {
  name: string;
  company: string | null;
  category: string;
  requests: number;
  uniqueIPs: number;
  topPaths: Array<{ path: string; count: number }>;
}

/** A programmatic client entry in a daily summary. */
export interface ProgrammaticStat {
  client: string;
  requests: number;
  uniqueIPs: number;
}

/** An agent entry in a daily summary. */
export interface AgentStat {
  name: string;
  company: string | null;
  requests: number;
  uniqueIPs: number;
  topPaths: Array<{ path: string; count: number }>;
  byTrigger?: Record<string, number>;
}

/** A daily traffic summary document. */
export interface DaySummary {
  date: string;
  domain: string;
  summary: {
    totalRequests: number;
    byCategory: Record<string, { requests: number; uniqueIPs: number }>;
  };
  topPaths: PathStat[];
  topReferrers: ReferrerStat[];
  aiBots: BotStat[];
  statusCodes: Record<string, number>;
  programmatic: ProgrammaticStat[];
  agents: AgentStat[];
  agentSignals: SignalSummary | null;
}
