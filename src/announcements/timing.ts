/** How long a launch's own read may take to still open the window at the main menu. */
export const LAUNCH_READ_MS = 3_000;
/** How long a button press waits for the server's word before it does nothing. */
export const PRESS_CHECK_MS = 2_000;
/** A `deferred` event waits this long before it is chosen again. */
export const DEFERRED_WAIT_MS = 10 * 60_000;

/** `promise`'s value if it settles within `ms`, else null (the promise runs on). */
export function within<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
  if (ms <= 0) return Promise.race([promise, Promise.resolve(null)]);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    (timer as { unref?: () => void }).unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}
