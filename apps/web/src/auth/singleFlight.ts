/**
 * Calls made while one is running share its result. Firebase refreshes an expired token once
 * per caller, so five requests at once would refresh it five times.
 */
export function singleFlight<T>(run: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | null = null;
  return () => {
    running ??= run().finally(() => {
      running = null;
    });
    return running;
  };
}
