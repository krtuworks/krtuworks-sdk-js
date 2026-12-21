import type { Raw, SeasonNames } from './model.js';

const isRaw = (v: unknown): v is Raw => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** The seasons of an answer by track: the `seasons` map, and the single `season` as the main track when the map has none. */
function seasonsOf(raw: Raw): Record<string, Raw> {
  const found: Record<string, Raw> = {};
  if (isRaw(raw.seasons)) for (const [track, value] of Object.entries(raw.seasons)) if (isRaw(value)) found[track] = value;
  if (!('main' in found) && isRaw(raw.season)) found.main = raw.season;
  return found;
}

/** The names the answer gives its seasons, with the season each name belongs to. */
export function seasonNamesOf(raw: Raw): SeasonNames {
  const names: SeasonNames = {};
  for (const [track, season] of Object.entries(seasonsOf(raw))) names[track] = { key: typeof season.key === 'string' ? season.key : '', name: typeof season.name === 'string' ? season.name : '' };
  return names;
}

/**
 * The answer with its seasons named by `names`: a season whose key differs from the one the names were read for
 * (the season changed meanwhile) has no name in this language and gets none, never another language's.
 */
export function withSeasonNames(raw: Raw, names: SeasonNames): Raw {
  const rename = (track: string, season: Raw): Raw => {
    const known = names[track];
    return { ...season, name: known && known.key === season.key ? known.name : '' };
  };
  const next: Raw = { ...raw };
  if (isRaw(raw.season)) next.season = rename('main', raw.season);
  if (isRaw(raw.seasons)) next.seasons = Object.fromEntries(Object.entries(raw.seasons).map(([track, value]) => [track, isRaw(value) ? rename(track, value) : value]));
  return next;
}
