/** The state of the very first launch (`first_launch_offline` while the app asks for a first online launch and the server could not be reached) and who is told when it changes. */
export class StartupState {
  private offline = false;
  private readonly listeners = new Set<(startup: 'ready' | 'first_launch_offline') => void>();

  get value(): 'ready' | 'first_launch_offline' {
    return this.offline ? 'first_launch_offline' : 'ready';
  }

  get isOffline(): boolean {
    return this.offline;
  }

  onChange(listener: (startup: 'ready' | 'first_launch_offline') => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setOffline(value: boolean): void {
    if (this.offline === value) return;
    this.offline = value;
    for (const listener of this.listeners) {
      try {
        listener(this.value);
      } catch {
        // the app's listener
      }
    }
  }
}
