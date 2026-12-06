/** One design unit at the 1280x800 design size; a host scale of 1 gives this unit. */
export const UI_UNIT_PX = 1.25;

/**
 * Valve's Steam Deck Verified rule: at 1280x800 no on-screen character under 9 px tall. A lowercase letter is
 * about 0.53 of the font size in the screens' fonts, so no text is under 17px there.
 */
export const DECK_MIN_TEXT_PX = 17;

/** The smallest text size the screens use, in units. */
export const SMALLEST_TEXT_UNITS = 14;

/** The unit is never smaller than this, whatever scale a game passes: the smallest text stays at the Deck minimum. */
export const UI_MIN_UNIT_PX = DECK_MIN_TEXT_PX / SMALLEST_TEXT_UNITS;

/** A size of `n` units in CSS. */
export const u = (n: number): string => `calc(var(--kw-u) * ${n})`;

/** The CSS value of a host-set scale: 1 = the size made for a 1280x800 screen. */
export function scaleUnit(scale: number): string {
  return `${UI_UNIT_PX * scale}px`;
}

/**
 * The unit rule: 1px on phones; on a landscape screen it grows with the screen like a game's interface (1.25px at
 * 1280x800, the same proportions at 1920x1080 and 2560x1440), on a portrait one with its width. A host-set
 * `--kw-scale-px` replaces it but never goes under `UI_MIN_UNIT_PX`.
 */
function unitRule(auto: string): string {
  return `max(var(--kw-scale-px, ${auto}), min(calc(var(--kw-scale-px, 0px) * 1000), ${UI_MIN_UNIT_PX}px))`;
}

export const UNIT_CSS = `
:host { --kw-u: ${unitRule('max(1px, min(0.15625vh, 0.09765625vw))')}; }
@media (orientation: portrait) { :host { --kw-u: ${unitRule('max(1px, min(0.15625vh, 0.16667vw))')}; } }
`;

/** Default colours by theme: dark (the default), light, or the device's. A page's own `--kw-*` values win over these. */
const DARK = `--kwd-surface: #1b1b1e; --kwd-raised: #26262b; --kwd-line: #34343a; --kwd-text: #f5f5f7; --kwd-muted: #a1a1a6; --kwd-accent: #ffbf23; --kwd-accent-ink: #1d1d1f; --kwd-danger: #ff6b5e; --kwd-danger-soft: rgba(255,107,111,.14); --kwd-backdrop: rgba(0,0,0,.55); --kwd-focus: #ffbf23; --kwd-mark: #ffbf23; --kwd-dot: #48484f; --kwd-hover: rgba(255,255,255,.05); --kwd-chip: rgba(38,38,43,.94); --kwd-sk: #252529; --kwd-sk-hi: #303035; --kwd-shadow: 0 24px 64px rgba(0,0,0,.6), 0 2px 8px rgba(0,0,0,.4);`;
const LIGHT = `--kwd-surface: #ffffff; --kwd-raised: #f2f2f5; --kwd-line: #e5e5ea; --kwd-text: #1d1d1f; --kwd-muted: #6e6e73; --kwd-accent: #ffbf23; --kwd-accent-ink: #1d1d1f; --kwd-danger: #d93a3f; --kwd-danger-soft: #fdebeb; --kwd-backdrop: rgba(10,12,16,.5); --kwd-focus: #1d1d1f; --kwd-mark: #1d1d1f; --kwd-dot: #d1d1d6; --kwd-hover: rgba(29,29,31,.045); --kwd-chip: rgba(255,255,255,.94); --kwd-sk: #e6e6eb; --kwd-sk-hi: #f4f4f7; --kwd-shadow: 0 24px 64px rgba(0,0,0,.35), 0 2px 8px rgba(0,0,0,.12);`;

export const THEME_CSS = `
:host { ${DARK} }
:host([data-theme="light"]) { ${LIGHT} }
@media (prefers-color-scheme: light) { :host([data-theme="auto"]) { ${LIGHT} } }
`;

/** `var(--kw-<name>)` with the theme's default behind it. */
export const c = (name: string): string => `var(--kw-${name}, var(--kwd-${name}))`;

export type UiTheme = 'dark' | 'light' | 'auto';

/** Puts a host-set scale and theme on an element that holds the screens. */
export function dress(element: HTMLElement, options: { scale?: number; theme?: UiTheme }): void {
  if (options.scale) element.style.setProperty('--kw-scale-px', scaleUnit(options.scale));
  element.dataset.theme = options.theme ?? 'dark';
}
