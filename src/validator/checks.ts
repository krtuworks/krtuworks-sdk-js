import { isKrtuworksError } from '../errors.js';
import type { Family } from '../families.js';
import type { Module } from '../config.js';

/**
 * The Krtuworks validator: one call checks the app's setup on this
 * machine, then runs a TEST round against the servers the way the build's release report counts it
 * (the server's release report): a guest signs in, a session opens, sends a heartbeat and ends, an
 * event batch, a save written and read back, a progress operation, a test bug report, the remote config
 * read. Every call names the build, so this run is what turns its report green on the partner console.
 *
 * The run uses the SDK's own store (the default one unless `store` names another): on this machine the
 * same TEST guest comes back run after run (new guests are limited per address and day). A new guest is
 * an adult that accepts the current terms (`birthDate`, `acceptedTerms` change that). The save goes to the
 * app's first save slot in TEST (`saveSlot` names another) as a new version; older ones stay in its history.
 * A run right after another waits out the slot's write limit (one write per 10 seconds) and saves again.
 */
export type ValidationStatus = 'PASSED' | 'FAILED' | 'SKIPPED';

export interface ValidationCheck {
  key: string;
  title: string;
  status: ValidationStatus;
  /** Why it failed or was skipped. */
  detail: string | null;
}

export interface ValidationReport {
  /** No check failed. */
  ok: boolean;
  build: string;
  checks: ValidationCheck[];
}

/** The event the validator sends: the first family whose module is on. */
export const PROBES: ReadonlyArray<{ module: Module; type: Family; data: Record<string, unknown> }> = [
  { module: 'ui', type: 'screen_view', data: { screen: 'krtuworks-validator' } },
  { module: 'performance', type: 'performance', data: { fps: 60 } },
  { module: 'settings', type: 'settings', data: { language: 'en' } },
  { module: 'errors', type: 'error', data: { kind: 'other', message: 'Krtuworks validator', handled: true } },
  { module: 'economy', type: 'balance', data: { currency: 'validator', amount: 0 } },
  { module: 'items', type: 'interaction', data: { kind: 'other', name: 'krtuworks-validator' } },
  { module: 'progression', type: 'progression', data: { action: 'checkpoint', level: 'krtuworks-validator', checkpoint: 'validator' } },
  { module: 'combat', type: 'damage', data: { amount: 0 } },
];

export const TITLES = {
  config: 'krtuworks-config.json names the app and its sign-in clients',
  build: 'The build is a version label the servers take',
  platform: 'The platform and the sign-in return are set',
  sign_in: 'Signed in as a TEST player',
  session: 'Opened a session, sent a heartbeat and ended it',
  events: 'An event batch was accepted',
  remote_config: 'Read the remote config',
  cloud_save: 'Wrote a save and read it back',
  progress: 'Sent a progress operation',
  bug_report: 'Sent a test bug report',
  crash_report: 'Sent a test crash report',
} as const;
export type CheckKey = keyof typeof TITLES;
export const ORDER = Object.keys(TITLES) as CheckKey[];
export const RUN: CheckKey[] = ['sign_in', 'session', 'events', 'remote_config', 'cloud_save', 'progress', 'bug_report', 'crash_report'];

export const check = (key: CheckKey, status: ValidationStatus, detail: string | null = null): ValidationCheck => ({ key, title: TITLES[key], status, detail });

export function why(err: unknown): string {
  if (isKrtuworksError(err)) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

