export interface PageDeps {
  sessions: { setForeground: (foreground: boolean) => void; end: () => Promise<void>; start: () => Promise<unknown>; ensure: (force?: boolean) => void };
  crashes: { setForeground: (foreground: boolean) => void; end: () => Promise<void> };
  /** Writes the event queue to the device. */
  persistEvents: () => Promise<void>;
  /** Writes the pending save writes to the device. */
  flushFileWrites: () => Promise<void>;
  /** An open "Announcements" section reads again; deferred events that are due go. */
  announcementsForeground: () => void;
  /** The level in play ends as a quit. */
  quitLevel: () => void;
  resetBackoff: () => void;
  refreshConfig: () => Promise<void>;
  flush: () => Promise<unknown>;
  /** A player plays and the app wants a play session (sessions on, the module on). */
  sessionWanted: () => boolean;
  stopped: () => boolean;
}

/** The page's life in a browser: in front or in the back, going away for good or into the back-forward cache, online again. */
export class PageWatch {
  constructor(private readonly d: PageDeps) {}

  /** Starts listening; returns what stops it. Outside a browser there is nothing to listen to. */
  attach(): Array<() => void> {
    if (typeof document === 'undefined' || typeof window === 'undefined') return [];
    // A page opened in a background tab is not in use until it is shown.
    this.foreground(document.visibilityState === 'visible');
    const visibility = () => {
      const visible = document.visibilityState === 'visible';
      this.foreground(visible);
      if (!visible) {
        void this.d.persistEvents().catch(() => undefined);
        void this.d.flushFileWrites().catch(() => undefined);
      } else {
        this.d.announcementsForeground();
      }
    };
    // A page kept in the back-forward cache may come back mid-level: its attempt stays open (one never back is not
    // told as a quit); a page that goes for good quits the level in play.
    const pagehide = (event: PageTransitionEvent) => {
      this.d.sessions.setForeground(false);
      // A page kept in the cache may come back; one that goes for good ended cleanly.
      if (event.persisted) this.d.crashes.setForeground(false);
      else void this.d.crashes.end().catch(() => undefined);
      if (!event.persisted) this.d.quitLevel();
      void this.d.persistEvents().catch(() => undefined);
      void this.d.flushFileWrites().catch(() => undefined);
      void this.d.sessions.end();
    };
    // Back from the back-forward cache: the game goes on where it was, so a session opens again (pagehide ended the last one).
    const pageshow = (event: PageTransitionEvent) => {
      if (!event.persisted || this.d.stopped()) return;
      this.foreground(document.visibilityState === 'visible');
      if (this.d.sessionWanted()) void this.d.sessions.start();
      void this.d.refreshConfig().catch(() => undefined);
      void this.d.flush().catch(() => undefined);
    };
    const online = () => {
      this.d.resetBackoff();
      this.d.sessions.ensure(true);
      void this.d.refreshConfig().catch(() => undefined);
      void this.d.flush().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', pagehide);
    window.addEventListener('pageshow', pageshow);
    window.addEventListener('online', online);
    return [
      () => document.removeEventListener('visibilitychange', visibility),
      () => window.removeEventListener('pagehide', pagehide),
      () => window.removeEventListener('pageshow', pageshow),
      () => window.removeEventListener('online', online),
    ];
  }

  private foreground(visible: boolean): void {
    this.d.sessions.setForeground(visible);
    this.d.crashes.setForeground(visible);
  }
}
