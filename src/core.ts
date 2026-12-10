// Runtime-neutral entry point (`agent-traffic-classifier/core`).
//
// Everything the package exports except the two log-file adapters, which read
// from disk with `fs`, `zlib`, `readline`, and `path`. Nothing reachable from
// this module may import a Node.js built-in, so it bundles for edge runtimes,
// workers, and browsers; test/core-entry.test.ts enforces that.

// Types
export type {
  LogEntry,
  ClassifyResult,
  ClassifiedEntry,
  SignalEntry,
  SignalClassifyResult,
  SignalHeuristic,
  IpInfo,
  IpLookup,
  BotEntry,
  BotDatabase,
  ClassifierOptions,
  FilterOptions,
  SignalClassifierOptions,
  ProxyAgentConfig,
  SessionOptions,
  SessionProfile,
  AgentSeed,
  SignalAgentSummary,
  SignalSummary,
  AggregateOptions,
  PathStat,
  ReferrerStat,
  BotStat,
  ProgrammaticStat,
  AgentStat,
  DaySummary,
  IpCorrelationOptions,
  CrossReferenceAgentIpsOptions,
  SpoofedBrowserOptions,
  ScannerOptions,
  BrowserFamily,
} from './types.js';

// Classification
export { createClassifier, defaultBotDb } from './classify.js';

// Filtering
export { createFilter } from './filter.js';

// Signal processing
export { createSignalClassifier } from './signals.js';

// IP intelligence adapter (convenience layer for cloud provider + country lookups)
export {
  createIpLookup,
  createCloudProviderLookup,
  createCountryLookup,
  buildCidrIndex,
  parseIpv4,
  parseCidr,
  matchesCidr,
} from './adapters/ip-ranges.js';
export type {
  CidrEntry,
  CloudProviderLookupOptions,
  CountryLookupOptions,
  IpLookupOptions,
} from './adapters/ip-ranges.js';

// Session attribution
export {
  buildSessionProfiles,
  buildAgentSeeds,
  reclassifyEntries,
  detectDuplicateRequestAgents,
  crossReferenceSignalIps,
  crossReferenceAgentIps,
  detectSpoofedBrowsers,
  detectScanners,
  isSameSiteReferrer,
  parseBrowserVersion,
  DEFAULT_AGENT_IP_WINDOW_SECONDS,
  DEFAULT_STALE_MAJORS,
  DEFAULT_REFERENCE_FLOOR,
} from './sessions.js';

// Date utilities
export { extractDateKey } from './date.js';

// Aggregation
export { aggregate, normalizePath } from './aggregate.js';
export {
  ROBOTS_TXT_RE,
  BARE_ORIGIN_REFERRER_RE,
  SEARCH_ENGINE_PATH_REFERRER_RE,
} from './sessions.js';

// Defaults (for consumer-side extension)
export { DEFAULT_PROGRAMMATIC, DEFAULT_EXACT_PROGRAMMATIC } from './defaults/programmatic.js';
export {
  DEFAULT_KNOWN_AGENTS,
  DEFAULT_DEV_TOOLS,
  DEFAULT_AGENT_TRIGGERS,
  DEFAULT_HEURISTICS,
  SUSPECTED_AGENTS,
  DEFAULT_ACCEPT_TAXONOMY,
  sentryBaggageHeuristic,
  exaFetchHeuristic,
  cursorFetchHeuristic,
  tracedProxyHeuristic,
  openCodeAcceptHeuristic,
  cursorHeuristic,
  EXA_FETCH_ACCEPT_PREFIX,
  EXA_FETCH_NAME,
  HTML_FIRST_CRAWLER_NAME,
  CURSOR_ACCEPT_PREFIX,
  OPENCODE_ACCEPT_PREFIXES,
  OPENCODE_SUSPECTED,
  chrome122Heuristic,
  conversationTrackingHeuristic,
  markdownMimeHeuristic,
  acceptTaxonomyHeuristic,
  missingBrowserHeadersHeuristic,
  plainTextFetcherHeuristic,
  spoofedBrowserHeuristic,
  SPOOFED_BROWSER_NAME,
} from './defaults/agents.js';
export type { AcceptPattern } from './defaults/agents.js';
export {
  DEFAULT_SKIP_EXTENSIONS,
  DEFAULT_SKIP_PATHS,
  DEFAULT_SKIP_PREFIXES,
  DEFAULT_SKIP_SUBSTRINGS,
} from './defaults/skip.js';
export {
  DEFAULT_PROBE_PATTERNS,
  DEFAULT_SCANNER_MIN_PROBES,
  DEFAULT_SCANNER_WINDOW_SECONDS,
  DEFAULT_SCANNER_CATEGORIES,
  SCANNER_NAME,
  PROBE_METHODS_ANY_4XX,
  PROBE_METHODS_MISSING,
  isProbePath,
  isProbeRequest,
} from './defaults/scanner.js';
export {
  DEFAULT_WINDOW_SECONDS,
  DEFAULT_PROXY_WINDOW_SECONDS,
  DEFAULT_PROXY_AGENT,
  CURSOR_PROXY_AGENT,
} from './defaults/sessions.js';
export {
  DEFAULT_TOP_PATHS_SKIP_CATEGORIES,
  DEFAULT_TOP_ITEM_PATHS_LIMIT,
} from './defaults/aggregate.js';
export {
  CATEGORY_UNKNOWN,
  CATEGORY_HUMAN,
  CATEGORY_PROGRAMMATIC,
  CATEGORY_OTHER_BOT,
  CATEGORY_AGENT,
  CATEGORY_SPOOFED_BROWSER,
  CATEGORY_SCANNER,
  CATEGORY_FEED_READER,
  AI_CATEGORY_PREFIX,
  UNIDENTIFIED_AGENT,
} from './defaults/categories.js';
