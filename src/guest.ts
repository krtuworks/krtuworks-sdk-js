import type { Clock } from './clock.js';
import type { ResolvedOptions } from './config.js';
import type { Identity } from './identity.js';
import { errorOf, form, send } from './transport.js';

export interface GuestDeps {
  opts: ResolvedOptions;
  identity: Pick<Identity, 'guestProof'>;
  fetchFn: typeof fetch;
  clock: Clock;
}

/** A guest's own account (no e-mail, no account site: the device key proves it). */
export class GuestAccount {
  constructor(private readonly d: GuestDeps) {}

  private async call(path: string, purpose: 'delete' | 'cancel_deletion' | 'export_download', extra: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const assertion = await this.d.identity.guestProof(purpose);
    const { body, headers } = form({ client_id: this.d.opts.clientId, assertion, ...extra });
    const answer = await send(this.d.fetchFn, this.d.clock, `${this.d.opts.idOrigin}${path}`, { method: 'POST', headers, body });
    if (answer.status >= 400) throw errorOf(answer);
    return answer.json ?? {};
  }

  /** Asks to delete this guest account; the date it is deleted on. */
  async requestDeletion(): Promise<{ deletionDate: string }> {
    const answer = await this.call('/v1/guest/deletion', 'delete', { confirm: 'true' });
    return { deletionDate: String(answer.deletionDate) };
  }

  async cancelDeletion(): Promise<{ status: string }> {
    const answer = await this.call('/v1/guest/deletion/cancel', 'cancel_deletion');
    return { status: String(answer.status) };
  }

  /** The guest's data copy: asks for a new one with `request`; a ready copy comes with a 15-minute download address. */
  async dataExport(options: { request?: boolean } = {}): Promise<Record<string, unknown>> {
    return this.call('/v1/guest/data-export', 'export_download', options.request ? { request: 'true' } : {});
  }
}
