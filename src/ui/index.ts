import type { Krtuworks } from '../client.js';
import { KrtuworksUi, type UiOptions } from './core.js';
import { defineElements, domHost, pageMemory } from './dom.js';

export {
  ACCOUNT_URL,
  KrtuworksUi,
  PRIVACY_URL,
  TERMS_URL,
  errorScreen,
  memoryMemory,
  type ChooseResult,
  type EnsureResult,
  type SaveCard,
  type SaveSummary,
  type UiAnswer,
  type UiDialog,
  type UiHost,
  type UiMemory,
  type UiOptions,
  type UiScreen,
} from './core.js';
export { DECK_MIN_TEXT_PX, UI_CSS, UI_MIN_UNIT_PX, UI_UNIT_PX, defineElements, domHost, pageMemory, scaleUnit, type UiTheme } from './dom.js';
export { FIRST_PICTURE_WAIT_MS, INPUT_GUARD_MS } from './announcements/draw.js';
export { MIN_AGE, ageOn, checkBirth, dateOrder, type DateOrder } from './format.js';
export { UI_TEXTS, textFor, type UiTextKey, type UiTexts } from './texts.js';

/**
 * The ready-made screens on this page: `await ui.ensurePlayer()` before the game starts, then
 * `<krtuworks-sign-in>` and `<krtuworks-account>` wherever the page wants them.
 */
export function createUi(client: Krtuworks, options: UiOptions = {}): KrtuworksUi {
  const ui = new KrtuworksUi(client, domHost({ texts: options.texts, scale: options.scale, theme: options.theme, locale: options.locale }), { memory: pageMemory(), ...options });
  defineElements(ui, { scale: options.scale, theme: options.theme });
  return ui;
}
