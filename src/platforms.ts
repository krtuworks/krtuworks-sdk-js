/** What kind of device a platform is: it decides how a player signs in and what the platform can sell. */
export type PlatformKind = 'desktop' | 'phone' | 'console' | 'web';

/** How a player of the platform signs in with Krtuworks ID: the system browser, the platform's authentication session, a code shown on another device, or the page itself. */
export type PlatformSignIn = 'browser' | 'app' | 'device-code' | 'page';

/** What the SDK reads from a platform's name: every decision about a platform asks one of these fields, never the name. */
export interface PlatformDescriptor {
  /** The platform's name as the server knows it (`STEAM`, `IOS`). */
  readonly name: string;
  readonly kind: PlatformKind;
  readonly signIn: PlatformSignIn;
  /** The platform gives a ticket that proves who is playing; false when it gives none. */
  readonly ticket: boolean;
  /** The server reads the player's licences (the game and its DLCs) from the platform. */
  readonly licences: boolean;
  /**
   * How the platform's ticket becomes the licence proof a game sends to its own server: the identity the ticket is made for and
   * the field of the proof that carries it (hex). Absent: the platform has no licence ticket.
   */
  readonly licenceProof?: { readonly identity: string; readonly field: string };
}

const table = new Map<string, PlatformDescriptor>();

/** Adds a platform; a second descriptor of the same name replaces the first. Returns a function that takes it out again. */
export function registerPlatform(descriptor: PlatformDescriptor): () => void {
  table.set(descriptor.name, descriptor);
  return () => {
    if (table.get(descriptor.name) === descriptor) table.delete(descriptor.name);
  };
}

/** The descriptor of a platform, or undefined for one nobody registered. */
export function platformOf(name: unknown): PlatformDescriptor | undefined {
  return typeof name === 'string' ? table.get(name) : undefined;
}

/** The names of every registered platform, in registration order. */
export function platformNames(): string[] {
  return [...table.keys()];
}

const desktop = (name: string, extra: Partial<PlatformDescriptor> = {}): PlatformDescriptor => ({
  name, kind: 'desktop', signIn: 'browser', ticket: false, licences: false, ...extra,
});
const phone = (name: string): PlatformDescriptor => ({ name, kind: 'phone', signIn: 'app', ticket: false, licences: false });
const console_ = (name: string): PlatformDescriptor => ({ name, kind: 'console', signIn: 'device-code', ticket: false, licences: false });

registerPlatform(desktop('STEAM', { ticket: true, licences: true, licenceProof: { identity: 'krtuworks-licence', field: 'steamTicket' } }));
registerPlatform(desktop('EPIC'));
registerPlatform(console_('XBOX'));
registerPlatform(console_('PLAYSTATION'));
registerPlatform(console_('NINTENDO'));
registerPlatform(phone('IOS'));
registerPlatform(phone('ANDROID'));
registerPlatform({ name: 'WEB', kind: 'web', signIn: 'page', ticket: false, licences: false });
registerPlatform(desktop('WINDOWS'));
registerPlatform(desktop('MACOS'));
registerPlatform(desktop('LINUX'));
