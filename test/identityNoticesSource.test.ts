import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
/** A call of the app's identity listeners from anywhere but the notice queue. */
const DIRECT = /\b(listeners|changeListeners|deletedListeners)\b[^\n]*(\bof\b|\.forEach\()|\bfor\s*\(\s*const\s+\w+\s+of\s+this\.(listeners|deletedListeners)\b/;

function sources(): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  for (const entry of readdirSync(SRC, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith('identity') && entry.name.endsWith('.ts')) out.push({ file: entry.name, text: readFileSync(SRC + entry.name, 'utf8') });
  }
  for (const name of readdirSync(`${SRC}identity`)) out.push({ file: `identity/${name}`, text: readFileSync(`${SRC}identity/${name}`, 'utf8') });
  return out;
}

test('only the notice queue calls the app identity listeners', () => {
  const files = sources();
  assert.ok(
    files.some((f) => f.file === 'identity/notices.ts'),
    'control: the identity files are where this looks',
  );
  const found = files.filter((f) => f.file !== 'identity/notices.ts').flatMap((f) => f.text.split('\n').flatMap((line, i) => (DIRECT.test(line) ? [`${f.file}:${i + 1}: ${line.trim()}`] : [])));
  assert.deepEqual(found, [], 'tell the app with emit (queued, delivered after the identity lock)');
  assert.ok(
    DIRECT.test('for (const listener of this.listeners) {'),
    'control: the guard sees the old direct loop',
  );
  assert.ok(!DIRECT.test('this.notices.tell(change);'), 'control: the queued way is no direct call');
});
