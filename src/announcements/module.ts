/** What a config read did to the module's state. */
export type ModuleChange = 'first' | 'same' | 'changed';

export interface ModuleTicket {
  generation: number;
  verified: boolean;
}

/** A refusal the server stands by for the module: the reads answer it while the owner keeps the module off. */
export const MODULE_OFF = 'module_disabled';

/**
 * The module's state in this run: the kept config only says what an offline launch shows, the first config read
 * of the run confirms it, a later change bumps the generation so answers sent before it are not applied.
 */
export class AnnouncementModule {
  private verified = false;
  private onByConfig = true;
  private offByRead = false;
  private generation = 0;

  /** Off: the reads answered `module_disabled` since the last config read, or the config read in this run says off. */
  get off(): boolean {
    return this.offByRead || (this.verified && !this.onByConfig);
  }

  ticket(): ModuleTicket {
    return { generation: this.generation, verified: this.verified };
  }

  /**
   * Whether an answer sent under `ticket` may be applied: none from before a real change of the module's
   * state; one sent before this run's first config read only when it agrees with what that read said.
   */
  applies(ticket: ModuleTicket, saw: 'on' | 'off'): boolean {
    if (ticket.generation !== this.generation) return false;
    if (!ticket.verified && this.verified) return saw === (this.onByConfig ? 'on' : 'off');
    return true;
  }

  /** A config read named the module's state: the first read of a run confirms it (no change), a later one may flip it. */
  read(on: boolean): ModuleChange {
    this.offByRead = false;
    if (!this.verified) {
      this.verified = true;
      this.onByConfig = on;
      return 'first';
    }
    if (on === this.onByConfig) return 'same';
    this.onByConfig = on;
    this.generation += 1;
    return 'changed';
  }

  markOffByRead(): void {
    this.offByRead = true;
  }
}
