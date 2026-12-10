// Runtime-neutral API (classification, signals, sessions, aggregation, defaults)
export * from './core.js';

// Apache adapter (convenience layer for Apache Combined Log Format)
export {
  parseLine,
  LOG_LINE_RE,
  parseApacheTs,
  parseApacheTzOffset,
  readLogFiles,
} from './adapters/apache.js';

// JSONL signal log adapter (convenience layer for PHP shim JSONL format)
export { parseSignalLog, parseSignalTs } from './adapters/jsonl-signals.js';
