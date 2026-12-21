import type { Api } from './api.js';

export interface ExperimentGroup {
  key: string;
  configKey: string;
  group: string;
  value: unknown;
}

/** The player's A/B groups: their values take over the remote config's. */
export class Experiments {
  private values = new Map<string, unknown>();

  constructor(private readonly d: { api: Api; subject: () => string | null }) {}

  /** The next player starts from the app's own values. */
  forget(): void {
    this.values = new Map();
  }

  async refresh(): Promise<ExperimentGroup[]> {
    const subject = this.d.subject();
    const answer = await this.d.api.player('/v1/me/experiments');
    const list = (answer.json?.experiments as ExperimentGroup[]) ?? [];
    // Another player came in while the answer was on its way: their groups are not these.
    if (this.d.subject() === subject) this.values = new Map(list.map((e) => [e.configKey, e.value]));
    return list;
  }

  has(key: string): boolean {
    return this.values.has(key);
  }

  get(key: string): unknown {
    return this.values.get(key);
  }
}
