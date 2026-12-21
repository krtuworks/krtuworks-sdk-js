import { Krtuworks } from './client.js';
import { CURRENT_TERMS, type KrtuworksAppConfig, type KrtuworksOptions } from './config.js';
import { platformNames, platformOf } from './platforms.js';
import { ORDER, RUN, check, why, type CheckKey, type ValidationCheck, type ValidationReport } from './validator/checks.js';
import { STEPS } from './validator/steps.js';

export { sentOrWhy } from './validator/steps.js';
export type { ValidationCheck, ValidationReport, ValidationStatus } from './validator/checks.js';

export interface ValidateOptions extends Omit<KrtuworksOptions, 'environment' | 'sessions'> {
  /** The slot to write and read back; default: the app's first save slot in TEST. */
  saveSlot?: string;
  /** A new TEST guest's date of birth (default 2000-01-01) and the terms it accepts (default the current ones). */
  birthDate?: string;
  acceptedTerms?: string;
}

const APP_ID = /^app_[0-9a-z]{20}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const BUILD = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const TYPES = ['GAME', 'MOBILE_APP', 'WEB_APP', 'DESKTOP_APP'];

/** What is wrong with krtuworks-config.json for this kind of client, if anything. */
export function configProblems(config: KrtuworksAppConfig | null | undefined, clientKind: 'web' | 'native'): string[] {
  if (!config || typeof config !== 'object') return ['the config is missing'];
  const problems: string[] = [];
  if (!APP_ID.test(String(config.appId))) problems.push('appId is not an app_ id');
  if (!SLUG.test(String(config.slug))) problems.push("slug is not the app's address name");
  if (config.type !== undefined && !TYPES.includes(config.type)) problems.push(`type is one of ${TYPES.join(', ')}`);
  const field = clientKind === 'web' ? 'webClientId' : 'clientId';
  for (const env of ['TEST', 'LIVE'] as const) {
    const id = config.environments?.[env]?.[field];
    const want = `${config.slug}.${env.toLowerCase()}.${clientKind}`;
    if (!id) problems.push(`environments.${env} has no ${field}`);
    else if (id !== want) problems.push(`environments.${env}.${field} is ${id}, not ${want}`);
  }
  return problems;
}

/** What is wrong with the platform and, for a web page, the sign-in return address, if anything. */
export function platformProblems(platform: unknown, clientKind: 'web' | 'native', redirectUri: string | undefined): string[] {
  const problems: string[] = [];
  if (!platformOf(platform)) problems.push(`platform is one of ${platformNames().join(', ')}`);
  if (clientKind === 'web') {
    let url: URL | null = null;
    try {
      url = redirectUri ? new URL(redirectUri) : null;
    } catch {
      url = null;
    }
    if (url?.protocol !== 'https:') problems.push("redirectUri is one of the web client's registered https return addresses");
  }
  return problems;
}

/** Checks this app's setup and runs a TEST round against the servers; never throws. */
export async function validate(options: ValidateOptions): Promise<ValidationReport> {
  const clientKind = options.clientKind ?? (typeof window === 'undefined' ? 'native' : 'web');
  const build = String(options.build);
  const results = new Map<CheckKey, ValidationCheck>();
  if (setupProblem(options, clientKind, build, results)) {
    for (const key of RUN) results.set(key, check(key, 'SKIPPED', 'Fix the config and the build first.'));
  } else {
    await roundWith(options, clientKind, results);
  }
  const checks = ORDER.map((key) => results.get(key) ?? check(key, 'SKIPPED', 'Not reached.'));
  return { ok: !checks.some((c) => c.status === 'FAILED'), build, checks };
}

/** The checks that need no server: the config, the build, the platform. True when the config or the build is wrong. */
function setupProblem(options: ValidateOptions, clientKind: 'web' | 'native', build: string, results: Map<CheckKey, ValidationCheck>): boolean {
  const config = configProblems(options.config, clientKind);
  results.set('config', check('config', config.length ? 'FAILED' : 'PASSED', config.length ? config.join('; ') : null));
  const buildOk = BUILD.test(build);
  results.set('build', check('build', buildOk ? 'PASSED' : 'FAILED', buildOk ? null : 'build is the app version, like 1.4.2 or 1.4.2+381 (letters, digits, . _ + -, at most 64)'));
  const platform = platformProblems(options.platform, clientKind, options.redirectUri);
  results.set('platform', check('platform', platform.length ? 'FAILED' : 'PASSED', platform.length ? platform.join('; ') : null));
  return config.length > 0 || !buildOk;
}

/** The TEST round: a guest signs in, then every step runs against the servers. */
async function roundWith(options: ValidateOptions, clientKind: 'web' | 'native', results: Map<CheckKey, ValidationCheck>): Promise<void> {
  const { saveSlot, birthDate, acceptedTerms, ...sdk } = options;
  let krtu: Krtuworks | null = null;
  try {
    krtu = await Krtuworks.initialize({ ...sdk, clientKind, environment: 'TEST', sessions: false });
    const k = krtu;
    try {
      if (!k.player) await k.signInAsGuest({ birthDate: birthDate ?? '2000-01-01', acceptedTerms: acceptedTerms ?? CURRENT_TERMS });
      await k.ready();
      results.set('sign_in', check('sign_in', 'PASSED'));
    } catch (err) {
      results.set('sign_in', check('sign_in', 'FAILED', why(err)));
      for (const key of RUN.slice(1)) results.set(key, check(key, 'SKIPPED', 'No TEST player could sign in.'));
      return;
    }
    // The modules the owner left on in TEST; the read that counts for the report comes last, once the build is known there.
    await k.refreshConfig().catch(() => undefined);
    const ctx = { k, modules: k.modules(), saveSlot };
    for (const step of STEPS) {
      try {
        results.set(step.key, (await step.run(ctx)) ?? check(step.key, 'PASSED'));
      } catch (err) {
        results.set(step.key, check(step.key, 'FAILED', why(err)));
      }
    }
  } catch (err) {
    for (const key of RUN) if (!results.has(key)) results.set(key, check(key, 'FAILED', why(err)));
  } finally {
    await krtu?.shutdown().catch(() => undefined);
  }
}
