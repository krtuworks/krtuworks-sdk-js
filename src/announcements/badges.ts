/** The unread count of the "Announcements" section per player, and who is told when it changes. */
export class AnnouncementBadges {
  private readonly unread = new Map<string, number>();
  private readonly listeners = new Set<(unreadCount: number) => void>();
  private lastTold: number | null = null;

  constructor(
    private readonly d: {
      subject: () => string | null;
      /** The module is off: the badge reads 0. */
      moduleOff: () => boolean;
    },
  ) {}

  /** The unread announcements of the section (0 while the module is off or nobody plays). */
  get count(): number {
    const owner = this.d.subject();
    if (!owner || this.d.moduleOff()) return 0;
    return this.unread.get(owner) ?? 0;
  }

  onChanged(listener: (unreadCount: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Tells the listeners the badge, when it differs from the last one told. */
  tell(): void {
    const value = this.count;
    if (value === this.lastTold) return;
    this.lastTold = value;
    for (const listener of this.listeners) {
      try {
        listener(value);
      } catch {
        // the app's listener
      }
    }
  }

  has(owner: string): boolean {
    return this.unread.has(owner);
  }

  /** Takes the value kept for a player who has none in memory yet; tells nobody. */
  seed(owner: string, value: number): void {
    this.unread.set(owner, value);
  }

  set(owner: string, value: number): void {
    this.unread.set(owner, Math.max(0, Math.floor(value)));
    if (owner === this.d.subject()) this.tell();
  }

  /** The count falls to `value` when that is below what is held (an announcement read here). */
  lower(owner: string, value: number): void {
    this.set(owner, Math.min(value, this.unread.get(owner) ?? value));
  }

  /** Off: no badge survives into a later on (that one is read anew). */
  forgetAll(): void {
    for (const owner of this.unread.keys()) this.unread.set(owner, 0);
  }

  forget(owner: string): void {
    this.unread.delete(owner);
  }
}
