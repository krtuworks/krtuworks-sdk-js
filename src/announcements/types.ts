export type AnnouncementSurface = 'popup' | 'inbox';

export interface AnnouncementImage {
  url: string;
  width: number;
  height: number;
}

export interface AnnouncementButton {
  label: string;
  /** `url`: an https address, opened only on a press, in the system browser. `deeplink`: the game's own text, opened by nothing. */
  kind: 'url' | 'deeplink';
  target: string;
}

/** One announcement in the player's language. Body text is plain: keep its line breaks, add no markup. */
export interface AnnouncementItem {
  id: string;
  title: string;
  body: string;
  /** The language given: the exact tag asked for, else the language alone, else the announcement's default. */
  locale: string;
  image: AnnouncementImage | null;
  button: AnnouncementButton | null;
  priority: number;
  startsAt: string;
  /** The popup's end. */
  endsAt: string;
  inboxUntil: string;
  buttonUntil: string | null;
  repeatHours: number;
  /** The server's proof it gave this announcement to this player; the SDK sends it back with every event. */
  ticket: string;
}

export interface InboxAnnouncement extends AnnouncementItem {
  read: boolean;
  closed: boolean;
  /** The popup's time is over; the announcement stays in the inbox until `inboxUntil`. */
  popupEnded: boolean;
}

export interface AnnouncementPopup {
  /** The window's pages, in order. None: no window. */
  pages: AnnouncementItem[];
  /** More announcements wait for a later launch. */
  more: boolean;
  unreadCount: number;
}

export interface AnnouncementInbox {
  items: InboxAnnouncement[];
  unreadCount: number;
  /** True for the copy kept on this device (no server answer now): it may not be current, and its buttons do not work. */
  stale: boolean;
}

export type AnnouncementState = 'visible' | 'hidden' | 'withdrawn' | 'scheduled' | 'ended' | 'unknown' | 'deferred';

export interface AnnouncementCheck {
  id: string;
  surface: AnnouncementSurface;
  /**
   * visible: `item` is its current form · hidden, withdrawn, scheduled (that surface's time has not begun), ended
   * (that surface's time is over), unknown: take it off the screen · deferred: keep it, its button off, ask again.
   * A state this SDK does not know is taken off the screen too.
   */
  state: AnnouncementState;
  item: AnnouncementItem | null;
}

/** What a button press may open; the game opens it (a URL in the system browser, a deeplink in its own way). */
export interface AnnouncementAction {
  id: string;
  kind: 'url' | 'deeplink';
  target: string;
}

export interface AnnouncementSettings {
  openRefreshSeconds: number;
  offlineDays: number;
  settingsVersion: number;
}

export interface AnnouncementsFlushResult {
  sent: number;
  stoppedBy: string | null;
}
