import type { Krtuworks } from '../client.js';
import type { Module } from '../config.js';
import { isKrtuworksError } from '../errors.js';
import type { SendResult } from '../sending.js';
import { PROBES, check, type CheckKey } from './checks.js';
import type { ValidationCheck } from './checks.js';

const SENDS = 5;
/** The server takes one write per slot per 10 s; the validator sits out a wait of at most WRITE_WAIT_S. */
const WRITE_LIMIT_S = 10;
const WRITE_WAIT_S = 15;

/** What a step has to work with: the SDK of the run, the modules the owner left on in TEST, the slot the app named. */
export interface StepContext {
  k: Krtuworks;
  modules: Record<Module, boolean>;
  saveSlot: string | undefined;
}

/** A step returns its own verdict (skipped, failed) or null when it passed; one that throws failed. */
export interface Step {
  key: CheckKey;
  run: (ctx: StepContext) => Promise<ValidationCheck | null>;
}

/**
 * Sends until nothing waits (another send may be running when this starts) and adds up what came back,
 * with what still waits at the end: the game's own SDK on the same store may have sent the validator's
 * item first, so "left this device unrefused" counts as sent.
 */
async function sendAll(krtu: Krtuworks): Promise<SendResult & { left: { events: number; progress: number; bugReports: number; crashReports: number } }> {
  const total: SendResult = {
    progress: { applied: 0, stoppedBy: null, values: {} },
    crashes: { sent: 0, dropped: [] },
    bugs: { sent: 0, dropped: [] },
    events: { sent: 0, rejected: [], stoppedBy: null },
    announcements: { sent: 0, stoppedBy: null },
  };
  let left = { events: 0, progress: 0, bugReports: 0, crashReports: 0 };
  for (let round = 0; round < SENDS; round += 1) {
    const r = await krtu.flush();
    total.progress.applied += r.progress.applied;
    total.progress.stoppedBy = r.progress.stoppedBy;
    total.crashes.sent += r.crashes.sent;
    total.crashes.dropped.push(...r.crashes.dropped);
    total.crashes.stoppedBy = r.crashes.stoppedBy;
    total.bugs.sent += r.bugs.sent;
    total.bugs.dropped.push(...r.bugs.dropped);
    total.bugs.stoppedBy = r.bugs.stoppedBy;
    total.events.sent += r.events.sent;
    total.events.rejected.push(...r.events.rejected);
    total.events.stoppedBy = r.events.stoppedBy;
    left = await krtu.waiting();
    if (!left.events && !left.progress && !left.bugReports && !left.crashReports) break;
    if (r.progress.stoppedBy || r.crashes.stoppedBy || r.bugs.stoppedBy || r.events.stoppedBy) break;
  }
  return { ...total, left };
}


/** A send's verdict: sent, or left this device with no refusal; otherwise why it was not. */
export const sentOrWhy = (sent: number, waiting: number, stoppedBy: string | null | undefined): string | null =>
  sent > 0 || (!waiting && !stoppedBy) ? null : (stoppedBy ?? 'not sent');

async function sessionStep({ k, modules }: StepContext): Promise<ValidationCheck | null> {
  if (!modules.sessions) return check('session', 'SKIPPED', 'The sessions module is off in TEST.');
  await k.sessionRound();
  return null;
}

async function eventsStep({ k, modules }: StepContext): Promise<ValidationCheck | null> {
  const probe = PROBES.find((p) => modules[p.module]);
  if (!probe) return check('events', 'SKIPPED', 'Every telemetry module the validator can use is off in TEST.');
  if (!k.track(probe.type, probe.data)) return check('events', 'FAILED', 'The event was not kept: statistics are off for this player, or the owner switched this build off.');
  const { events: sent, left } = await sendAll(k);
  if (sent.rejected.length) return check('events', 'FAILED', sent.rejected.map((r) => r.code).join(', '));
  const not = sentOrWhy(sent.sent, left.events, sent.stoppedBy);
  return not ? check('events', 'FAILED', not) : null;
}

async function cloudSaveStep({ k, modules, saveSlot }: StepContext): Promise<ValidationCheck | null> {
  if (!modules.cloudSave) return check('cloud_save', 'SKIPPED', 'The cloudSave module is off in TEST.');
  const { slots } = await k.files.list();
  const usable = slots.filter((s) => !s.retired && s.kind !== 'DEVICE_SETTINGS');
  const slot = saveSlot ? usable.find((s) => s.key === saveSlot) : usable[0];
  if (!slot) return saveSlot ? check('cloud_save', 'FAILED', `The app has no slot ${saveSlot} in TEST.`) : check('cloud_save', 'SKIPPED', 'The app has no save slot in TEST.');
  const bytes = new TextEncoder().encode(`krtuworks-validator ${new Date().toISOString()}`);
  const conditional = slot.kind === 'SAVE' || slot.kind === 'PROFILE';
  try {
    await k.files.save(slot.key, bytes, conditional ? { base: slot.file?.id ?? null } : {});
  } catch (err) {
    const refused = await saveAgain(k, slot.key, err);
    if (refused) return check('cloud_save', 'FAILED', refused);
  }
  const back = await k.files.read(slot.key);
  const same = !!back && back.bytes.length === bytes.length && back.bytes.every((b, i) => b === bytes[i]);
  return same ? null : check('cloud_save', 'FAILED', `The save read back from ${slot.key} is not the one written.`);
}

/** A slot takes one write per 10 seconds: a run right after another waits and sends the same save again. Returns the code of a refusal. */
async function saveAgain(k: Krtuworks, slotKey: string, err: unknown): Promise<string | null> {
  const wait = isKrtuworksError(err, 'too_many_writes') ? (err.retryAfter ?? WRITE_LIMIT_S) : Infinity;
  if (wait > WRITE_WAIT_S) throw err;
  await new Promise((r) => setTimeout(r, wait * 1000 + 250));
  // An older save of this slot left by another run is replaced by this one; only this one's outcome counts.
  const resent = (await k.files.resume()).filter((u) => u.slot === slotKey && u.outcome !== 'replaced');
  // The SDK may have sent it again by itself meanwhile; the read back shows whether it landed.
  return resent.find((u) => u.outcome !== 'saved')?.code ?? null;
}

async function progressStep({ k, modules }: StepContext): Promise<ValidationCheck | null> {
  if (!modules.achievements) return check('progress', 'SKIPPED', 'The achievements module is off in TEST.');
  const achievement = (await k.getProgress()).achievements.find((a) => !a.retired);
  if (!achievement) return check('progress', 'SKIPPED', 'The app has no achievement in TEST.');
  const before = k.progressRefusals.length;
  await k.unlockAchievement(achievement.key);
  const { progress: sent, left } = await sendAll(k);
  const refused = k.progressRefusals.slice(before).find((r) => r.key === achievement.key);
  if (refused) return check('progress', 'FAILED', refused.code);
  const not = sentOrWhy(sent.applied, left.progress, sent.stoppedBy);
  return not ? check('progress', 'FAILED', not) : null;
}

async function bugReportStep({ k, modules }: StepContext): Promise<ValidationCheck | null> {
  if (!modules.bugReports) return check('bug_report', 'SKIPPED', 'The bugReports module is off in TEST.');
  const { reportId } = await k.reportBug({ category: 'OTHER', description: 'A test report from the Krtuworks validator.' });
  const { bugs: sent, left } = await sendAll(k);
  const dropped = sent.dropped.find((d) => d.reportId === reportId);
  if (dropped) return check('bug_report', 'FAILED', dropped.code);
  const not = sentOrWhy(sent.sent, left.bugReports, sent.stoppedBy);
  return not ? check('bug_report', 'FAILED', not) : null;
}

async function crashReportStep({ k, modules }: StepContext): Promise<ValidationCheck | null> {
  if (!modules.crashReports) return check('crash_report', 'SKIPPED', 'The crashReports module is off in TEST.');
  const made = await k.reportCrash(new Error('A test crash from the Krtuworks validator'), { handled: true });
  if (!made) return check('crash_report', 'FAILED', 'The crash was not kept on this device.');
  const { crashes: sent, left } = await sendAll(k);
  const dropped = sent.dropped.find((d) => d.reportId === made.reportId && d.part === 'report');
  if (dropped) return check('crash_report', 'FAILED', dropped.code);
  const not = sentOrWhy(sent.sent, left.crashReports, sent.stoppedBy);
  return not ? check('crash_report', 'FAILED', not) : null;
}

async function remoteConfigStep({ k }: StepContext): Promise<ValidationCheck | null> {
  await k.refreshConfig();
  return null;
}

/** The checks that run against the servers after the sign-in, in the order they run. */
export const STEPS: readonly Step[] = [
  { key: 'session', run: sessionStep },
  { key: 'events', run: eventsStep },
  { key: 'cloud_save', run: cloudSaveStep },
  { key: 'progress', run: progressStep },
  { key: 'bug_report', run: bugReportStep },
  { key: 'crash_report', run: crashReportStep },
  { key: 'remote_config', run: remoteConfigStep },
];
