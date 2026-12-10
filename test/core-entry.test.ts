import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { builtinModules } from 'module';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import * as core from '../src/core.js';
import * as main from '../src/index.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// Static `import`/`export ... from` statements and side-effect imports, matched
// at the start of a line so doc-comment examples are not picked up.
const IMPORT_RE =
  /^(?:import|export)\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?|\w+(?:\s*,\s*\{[^}]*\})?)\s+from\s*['"]([^'"]+)['"]|^import\s*['"]([^'"]+)['"]/gm;

function isBuiltin(specifier: string): boolean {
  return specifier.startsWith('node:') || builtinModules.includes(specifier.split('/')[0]);
}

/**
 * Walk the static import graph from a source module and return every bare
 * (package or built-in) specifier it reaches. Type-only imports are erased
 * at build time and are skipped.
 */
function bareImports(entry: string): Set<string> {
  const seen = new Set<string>();
  const bare = new Set<string>();
  const stack = [join(srcDir, entry)];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.endsWith('.json')) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(IMPORT_RE)) {
      if (/^\s*(?:import|export)\s+type\b/.test(match[0])) continue;
      const specifier = match[1] ?? match[2];
      if (specifier.startsWith('.')) {
        stack.push(resolve(dirname(file), specifier.replace(/\.js$/, '.ts')));
      } else {
        bare.add(specifier);
      }
    }
  }
  return bare;
}

describe('core entry point', () => {
  it('is exported as ./core', () => {
    expect(pkg.exports['./core']).toEqual({
      types: './dist/core.d.ts',
      import: './dist/core.js',
    });
  });

  it('reaches no Node.js built-in modules', () => {
    const bare = [...bareImports('core.ts')];
    expect(bare.filter(isBuiltin)).toEqual([]);
    // Every remaining specifier is a declared runtime dependency.
    expect(bare.filter((s) => !(s in pkg.dependencies))).toEqual([]);
    expect(bare).toContain('isbot');
  });

  it('detects the built-ins the main entry reaches', () => {
    // Guards the walker itself: if it stopped following imports, the test
    // above would pass vacuously.
    const builtins = [...bareImports('index.ts')].filter(isBuiltin).sort();
    expect(builtins).toEqual(['fs', 'fs/promises', 'path', 'readline', 'zlib']);
  });

  it('exports everything the main entry does except the file adapters', () => {
    const adapterOnly = [
      'LOG_LINE_RE',
      'parseApacheTs',
      'parseApacheTzOffset',
      'parseLine',
      'parseSignalLog',
      'parseSignalTs',
      'readLogFiles',
    ];
    const missing = Object.keys(main)
      .filter((name) => !(name in core))
      .sort();
    expect(missing).toEqual(adapterOnly);
    for (const name of Object.keys(core)) {
      expect(main[name as keyof typeof main]).toBe(core[name as keyof typeof core]);
    }
  });

  it('classifies from the core entry', () => {
    const classify = core.createClassifier();
    expect(
      classify('Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)').category,
    ).not.toBe(core.CATEGORY_HUMAN);
  });
});
