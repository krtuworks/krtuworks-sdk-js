import { KrtuworksError } from '../errors.js';

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The address of a studio server call: https, or http for this machine only (the token must not cross a network in the clear). */
export function studioTarget(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new KrtuworksError('invalid_request', 'The studio server address is not a URL.');
  }
  const local = parsed.protocol === 'http:' && LOCAL_HOSTS.has(parsed.hostname);
  if (parsed.protocol !== 'https:' && !local) throw new KrtuworksError('invalid_request', 'The studio server address must be https (http only for localhost).');
  return parsed.toString();
}
