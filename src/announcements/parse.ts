import type { AnnouncementButton, AnnouncementItem, InboxAnnouncement } from './types.js';

export type Raw = Record<string, unknown>;

export const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

export const text = (v: unknown): string => (typeof v === 'string' ? v : '');
export const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
export const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
export const list = (v: unknown): Raw[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) as Raw[]) : []);

/** Reads one announcement as the server sent it; one without an id or ticket is no announcement. */
export function announcementOf(raw: Raw): AnnouncementItem | null {
  const id = text(raw.id);
  const ticket = text(raw.ticket);
  if (!id || !ticket) return null;
  const image = raw.image && typeof raw.image === 'object' ? (raw.image as Raw) : null;
  const button = raw.button && typeof raw.button === 'object' ? (raw.button as Raw) : null;
  const kind = button?.kind === 'url' || button?.kind === 'deeplink' ? button.kind : null;
  return {
    id,
    title: text(raw.title),
    body: text(raw.body),
    locale: text(raw.locale),
    image: image && text(image.url) ? { url: text(image.url), width: num(image.width), height: num(image.height) } : null,
    button: button && kind && text(button.target) ? { label: text(button.label), kind, target: text(button.target) } : null,
    priority: num(raw.priority),
    startsAt: text(raw.startsAt),
    endsAt: text(raw.endsAt),
    inboxUntil: text(raw.inboxUntil),
    buttonUntil: textOrNull(raw.buttonUntil),
    repeatHours: num(raw.repeatHours, 24),
    ticket,
  };
}

export function inboxOf(raw: Raw): InboxAnnouncement | null {
  const item = announcementOf(raw);
  return item ? { ...item, read: raw.read === true, closed: raw.closed === true, popupEnded: raw.popupEnded === true } : null;
}

export const timeOf = (iso: string | null): number | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

/** The button as it stands at `nowMs` (server time): none after its end. */
export function buttonAt(item: AnnouncementItem, nowMs: number): AnnouncementButton | null {
  if (!item.button) return null;
  const until = timeOf(item.buttonUntil);
  return until !== null && nowMs >= until ? null : item.button;
}

/** The language tag the reads send: the app's own, else the browser's; none when it is not a tag. */
export function localeOf(configured: string | null | undefined): string | undefined {
  const tag = configured ?? (typeof navigator === 'undefined' ? undefined : navigator.language);
  return tag && LOCALE.test(tag) ? tag : undefined;
}
