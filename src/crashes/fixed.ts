import type { Api } from '../api.js';
import { KrtuworksError } from '../errors.js';
import { withLock } from '../locks.js';
import type { KrtuStore } from '../store.js';
import { TOLD_KEPT, type CrashIssueView, type FixedState } from './model.js';

/** The issues fixed since the last look; the first look of a player on this device only learns what was already fixed. */
export function newlyFixedIssues(issues: CrashIssueView[], state: FixedState | undefined): { fixed: CrashIssueView[]; state: FixedState } {
  const fixedIds = issues.filter((i) => i.status === 'RESOLVED').map((i) => i.id);
  if (!state) return { fixed: [], state: { told: fixedIds.slice(0, TOLD_KEPT) } };
  const told = new Set(state.told);
  const fixed = issues.filter((i) => i.status === 'RESOLVED' && !told.has(i.id));
  return { fixed, state: { told: [...new Set([...fixedIds, ...state.told])].slice(0, TOLD_KEPT) } };
}

export interface FixesDeps {
  clientId: string;
  store: KrtuStore;
  api: Api;
  subject: () => string | null;
}

/** The player's crash issues, and the fixes the player is told of. */
export class CrashFixes {
  private readonly listeners = new Set<(issue: CrashIssueView) => void>();

  constructor(private readonly d: FixesDeps) {}

  private key(subject: string): string {
    return `krtu:${this.d.clientId}:crashesFixed:${subject}`;
  }

  /** This device keeps a record of the player's fixes once a crash of theirs is known here (a report made, an end seen): its fixes are then told. */
  async keepRecord(subject: string | null): Promise<void> {
    if (subject && !(await this.d.store.get(this.key(subject)))) await this.d.store.set(this.key(subject), { told: [] } satisfies FixedState);
  }

  async forget(subject: string): Promise<void> {
    await this.d.store.delete(this.key(subject));
  }

  async mine(): Promise<CrashIssueView[]> {
    const subject = this.d.subject();
    const answer = await this.d.api.player('/v1/me/crashes');
    const issues = (answer.json?.issues ?? []) as CrashIssueView[];
    if (subject) await withLock(`${this.key(subject)}:lock`, () => this.tell(subject, issues));
    if (this.d.subject() !== subject) throw new KrtuworksError('context_changed', 'The player changed while the crashes were read; they were dropped.');
    return issues;
  }

  /** At a player's arrival: only when this device keeps a record for them (they crashed here, or the app read their crashes). */
  async check(): Promise<void> {
    const subject = this.d.subject();
    if (subject && (await this.d.store.get(this.key(subject)))) await this.mine();
  }

  private async tell(subject: string, issues: CrashIssueView[]): Promise<void> {
    const kept = await this.d.store.get<FixedState>(this.key(subject));
    if (this.d.subject() !== subject) return;
    const { fixed, state } = newlyFixedIssues(issues, kept);
    const untold = new Set(this.listeners.size ? [] : fixed.map((i) => i.id));
    for (const issue of fixed) {
      for (const listener of this.listeners) {
        try {
          listener(issue);
        } catch {
          // the app's listener
        }
      }
    }
    await this.d.store.set(this.key(subject), { told: state.told.filter((id) => !untold.has(id)) } satisfies FixedState);
  }

  onFixed(listener: (issue: CrashIssueView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
