import assert from 'node:assert/strict';
import test from 'node:test';
import { UI_CSS, UI_MIN_UNIT_PX, UI_UNIT_PX, scaleUnit } from '../src/ui/dom.js';

// Valve's Steam Deck Verified rule: at 1280x800 no on-screen character is under 9 px tall (12 px recommended).
// A lowercase letter is about 0.53 of the font size in the screens' fonts, so every text is at least 17px there.
const DECK_MIN_FONT_PX = 17;
const DECK = { width: 1280, height: 800 };

/** The unit the landscape rule gives at a screen size, read from the stylesheet's own formula. */
function unitAt(css: string, width: number, height: number): number {
  const rule = /:host \{ --kw-u: max\(var\(--kw-scale-px, max\(1px, min\(([\d.]+)vh, ([\d.]+)vw\)\)\)/.exec(css);
  assert.ok(rule, 'the landscape unit rule is in the stylesheet');
  return Math.max(1, Math.min((Number(rule[1]) * height) / 100, (Number(rule[2]) * width) / 100));
}

/** Every font size the stylesheet sets, in px at a unit; a value it cannot read comes back as NaN. */
function fontSizes(css: string, unit: number): { rule: string; px: number }[] {
  const found: { rule: string; px: number }[] = [];
  for (const match of css.matchAll(/([^{};]*)\{([^{}]*)\}/g)) {
    for (const declaration of match[2].matchAll(/font-size:\s*([^;]+);/g)) {
      const value = declaration[1].trim();
      const scaled = /^calc\(var\(--kw-u\) \* ([\d.]+)\)$/.exec(value);
      const fixed = /^([\d.]+)px$/.exec(value);
      found.push({ rule: match[1].trim(), px: scaled ? Number(scaled[1]) * unit : fixed ? Number(fixed[1]) : Number.NaN });
    }
  }
  return found;
}

function tooSmallOnDeck(css: string): { rule: string; px: number }[] {
  return fontSizes(css, unitAt(css, DECK.width, DECK.height)).filter((size) => !(size.px >= DECK_MIN_FONT_PX));
}

/** The unit the portrait rule gives: it follows the width, so a tablet held upright is not drawn at phone size. */
function portraitUnitAt(css: string, width: number, height: number): number {
  const rule = /@media \(orientation: portrait\) \{ :host \{ --kw-u: max\(var\(--kw-scale-px, max\(1px, min\(([\d.]+)vh, ([\d.]+)vw\)\)\)/.exec(css);
  assert.ok(rule, 'the portrait unit rule is in the stylesheet');
  return Math.max(1, Math.min((Number(rule[1]) * height) / 100, (Number(rule[2]) * width) / 100));
}

test('a portrait screen follows its width: phones keep 1px, an upright tablet grows', () => {
  assert.equal(portraitUnitAt(UI_CSS, 390, 844), 1);
  assert.ok(portraitUnitAt(UI_CSS, 768, 1024) > 1.25 && portraitUnitAt(UI_CSS, 820, 1180) > portraitUnitAt(UI_CSS, 768, 1024));
});

test('the screens grow with a landscape screen: 1.25px at 1280x800, the same proportions at 1920x1080 and 2560x1440', () => {
  assert.equal(unitAt(UI_CSS, 1280, 800), UI_UNIT_PX);
  assert.equal(unitAt(UI_CSS, 1920, 1080) / 1080, unitAt(UI_CSS, 2560, 1440) / 1440);
  assert.equal(unitAt(UI_CSS, 390, 844), 1, 'control: a phone keeps the 1px unit');
});

test("every ready-made screen's text clears the Steam Deck minimum at 1280x800", () => {
  const sizes = fontSizes(UI_CSS, UI_UNIT_PX);
  assert.ok(sizes.length >= 10, 'the stylesheet sets its font sizes');
  assert.deepEqual(tooSmallOnDeck(UI_CSS), []);
});

test('control: a style under the minimum is caught, scaled or fixed', () => {
  assert.deepEqual(tooSmallOnDeck(`${UI_CSS}\n.tiny { font-size: calc(var(--kw-u) * 12); }`).map((s) => s.rule), ['.tiny']);
  assert.deepEqual(tooSmallOnDeck(`${UI_CSS}\n.fixed { font-size: 14px; }`).map((s) => s.rule), ['.fixed']);
  assert.deepEqual(tooSmallOnDeck(`${UI_CSS}\n.odd { font-size: 1em; }`).map((s) => s.rule), ['.odd'], 'a size it cannot read counts as too small');
});

test("a host's scale sets the unit: 1 is the 1280x800 size", () => {
  assert.equal(scaleUnit(1), '1.25px');
  assert.equal(scaleUnit(2), '2.5px');
});

/** The unit a host-set scale gives, read from the stylesheet's floor: never under the stylesheet's minimum. */
function hostUnit(css: string, scalePx: number): number {
  const floor = /min\(calc\(var\(--kw-scale-px, 0px\) \* 1000\), ([\d.]+)px\)/.exec(css);
  return floor ? Math.max(scalePx, Math.min(scalePx * 1000, Number(floor[1]))) : scalePx;
}

test('whatever scale the game passes, the smallest text stays at the Deck minimum (control: a scale above it is used as given; without the floor a small scale fails)', () => {
  const small = hostUnit(UI_CSS, 0.5 * UI_UNIT_PX);
  assert.equal(small, UI_MIN_UNIT_PX);
  assert.deepEqual(fontSizes(UI_CSS, small).filter((s) => !(s.px >= DECK_MIN_FONT_PX)), []);
  assert.equal(hostUnit(UI_CSS, 2 * UI_UNIT_PX), 2 * UI_UNIT_PX);
  const unfloored = UI_CSS.replaceAll(/min\(calc\(var\(--kw-scale-px, 0px\) \* 1000\), [\d.]+px\)/g, '0px');
  assert.ok(fontSizes(unfloored, hostUnit(unfloored, 0.5 * UI_UNIT_PX)).some((s) => s.px < DECK_MIN_FONT_PX));
});
