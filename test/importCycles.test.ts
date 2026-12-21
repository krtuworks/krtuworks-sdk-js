import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

// A module that imports its own importers works only while the load order stays lucky. The check reads
// the runtime imports of every file under src/ (type-only imports are erased, so they are no cycle) and
// fails on any circular group.
const SRC = join(process.cwd(), 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') && !name.endsWith('.d.ts') ? [path] : [];
  });
}

const strip = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');

/** The module specifiers a file loads at run time: `import x from`, `import 'x'`, `export ... from`, `import('x')`. */
function runtimeImports(source: string): string[] {
  const code = strip(source);
  const found: string[] = [];
  const fromPattern = /(?:^|[\n;])\s*(import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(fromPattern)) {
    if (m[2]) continue;
    // `import { type A, type B } from` loads nothing once every name is a type.
    const names = m[3].match(/^\{([\s\S]*)\}$/);
    if (m[1] === 'import' && names && names[1].split(',').map((n) => n.trim()).filter(Boolean).every((n) => n.startsWith('type '))) continue;
    found.push(m[4]);
  }
  for (const m of code.matchAll(/(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]/g)) found.push(m[1]);
  for (const m of code.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) found.push(m[1]);
  return found;
}

/** Strongly connected groups of more than one file (a file importing itself counts too). */
function cycleGroups(graph: Map<string, string[]>): string[][] {
  let counter = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const groups: string[][] = [];
  const visit = (node: string): void => {
    index.set(node, counter);
    low.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node) ?? []) {
      if (!index.has(next)) {
        visit(next);
        low.set(node, Math.min(low.get(node)!, low.get(next)!));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node)!, index.get(next)!));
      }
    }
    if (low.get(node) === index.get(node)) {
      const group: string[] = [];
      for (;;) {
        const member = stack.pop()!;
        onStack.delete(member);
        group.push(member);
        if (member === node) break;
      }
      if (group.length > 1 || (graph.get(node) ?? []).includes(node)) groups.push(group.sort());
    }
  };
  for (const node of graph.keys()) if (!index.has(node)) visit(node);
  return groups;
}

function importGraph(): Map<string, string[]> {
  const files = sourceFiles(SRC);
  const known = new Set(files);
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const targets: string[] = [];
    for (const spec of runtimeImports(readFileSync(file, 'utf8'))) {
      if (!spec.startsWith('.')) continue;
      const base = join(dirname(file), spec.replace(/\.js$/, ''));
      const target = [`${base}.ts`, join(base, 'index.ts')].find((candidate) => known.has(candidate));
      if (target) targets.push(target);
    }
    graph.set(file, targets);
  }
  return graph;
}

const name = (group: string[]): string => group.map((f) => relative(SRC, f)).join(' <-> ');

test('no circular import under src/', () => {
  const graph = importGraph();
  assert.ok(graph.size > 20, 'the source files were not found: this check would be vacuous');
  assert.deepEqual(cycleGroups(graph).map(name).sort(), [], 'circular imports: break the cycle');
});

test('control: the cycle finder sees a loop, a self-import and a type-only import is no loop', () => {
  const loop = new Map([['a', ['b']], ['b', ['c']], ['c', ['a']], ['d', ['a']]]);
  assert.deepEqual(cycleGroups(loop), [['a', 'b', 'c']]);
  assert.deepEqual(cycleGroups(new Map([['a', ['a']]])), [['a']]);
  assert.deepEqual(cycleGroups(new Map([['a', ['b']], ['b', []]])), []);
  assert.deepEqual(runtimeImports("import type { A } from './a.js';\nimport { type B } from './b.js';\nimport { C } from './c.js';\nexport { D } from './d.js';\nexport type { E } from './e.js';\nimport './f.js';"), ['./c.js', './d.js', './f.js']);
});
