import { UI_TEXTS } from '../contractData.js';

export { UI_TEXTS };

export type UiTextKey = keyof typeof UI_TEXTS;
export type UiTexts = Partial<Record<UiTextKey, string>>;

/**
 * The sentence split around its `{name}` marks, for a screen that puts something other than text
 * there (the terms sentence's two links): `['I accept the ', {mark: 'terms'}, ' and the ', …]`.
 */
export function textSegments(texts: UiTexts, key: UiTextKey): Array<string | { mark: string }> {
  const template = texts[key] ?? UI_TEXTS[key];
  const out: Array<string | { mark: string }> = [];
  let at = 0;
  for (const found of template.matchAll(/\{([a-zA-Z]+)\}/g)) {
    if (found.index > at) out.push(template.slice(at, found.index));
    out.push({ mark: found[1] });
    at = found.index + found[0].length;
  }
  if (at < template.length) out.push(template.slice(at));
  return out;
}

/** The game's sentence for `key`, else the English one, with `{name}` filled from `vars`. */
export function textFor(texts: UiTexts, key: UiTextKey, vars: Record<string, string> = {}): string {
  const template = texts[key] ?? UI_TEXTS[key];
  return template.replace(/\{([a-zA-Z]+)\}/g, (whole, name: string) => (name in vars ? vars[name] : whole));
}
