import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FAMILY_MODULE, MODULES, moduleOfEventType } from '../src/config.js';

const contractDir = fileURLToPath(new URL('../../contract/', import.meta.url));

test('the SDKs and the server agree on the shared lists, and the check fails when one copy differs', { skip: existsSync(contractDir) ? false : 'the contract check lives in the SDK tree, not in the published repository' }, () => {
  for (const args of [['check.cjs'], ['--test', 'check.test.cjs']]) {
    const run = spawnSync(process.execPath, args, { cwd: contractDir, encoding: 'utf8' });
    assert.equal(run.status, 0, `${args.join(' ')}\n${run.stdout}${run.stderr}`);
  }
});

test('every family belongs to a listed module; a type that is no family is the app\'s own (control: a family keeps its module)', () => {
  for (const [family, module] of Object.entries(FAMILY_MODULE)) {
    assert.ok(MODULES.includes(module), `${family} -> ${module}`);
    assert.equal(moduleOfEventType(family), module);
  }
  assert.equal(moduleOfEventType('boss_fight'), 'customEvents');
});
