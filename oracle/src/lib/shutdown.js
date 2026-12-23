/** Stays under the Kubernetes default `terminationGracePeriodSeconds` of 30. */
export const DEFAULT_GRACE_MS = 25_000;
/** Extra time for closing the server and pool before the process is forced out. */
const CLOSE_MS = 3_000;

/**
 * Build a shutdown handler that lets in-flight work finish before the database
 * pool closes.
 *
 * In order: stop scheduling, wait up to `graceMs` for the in-flight promises,
 * close the HTTP server, end the pool, exit. The server stays open while
 * draining so `/health` can answer 503. A second timer forces the exit if
 * closing itself hangs (`pool.end()` waits for checked-out clients).
 *
 * @param {object} deps
 * @param {() => void} deps.stop - mark the daemon stopping and clear timers
 * @param {() => Array<Promise<unknown>|undefined>} deps.inFlight
 * @param {{ close: Function }} deps.server
 * @param {{ end: () => Promise<void> }} deps.pool
 * @param {number} [deps.graceMs]
 * @param {(code: number) => void} [deps.exit]
 * @returns {(signal: string) => Promise<void>} safe to call more than once
 */
export function createShutdown({
  stop,
  inFlight,
  server,
  pool,
  graceMs = DEFAULT_GRACE_MS,
  exit = process.exit,
}) {
  let started;

  const drain = async (signal) => {
    console.log(`[oracle] ${signal} received, shutting down`);
    stop();
    const forced = setTimeout(() => {
      console.error("[oracle] shutdown hung, forcing exit");
      exit(1);
    }, graceMs + CLOSE_MS);

    let graceTimer;
    const drained = await Promise.race([
      Promise.allSettled(inFlight()).then(() => true),
      new Promise((resolve) => {
        graceTimer = setTimeout(resolve, graceMs, false);
      }),
    ]);
    clearTimeout(graceTimer);
    if (!drained) {
      console.error(
        `[oracle] work still in flight after ${graceMs}ms; exiting anyway`,
      );
    }

    server.close();
    try {
      await pool.end();
    } catch (err) {
      console.error(`[oracle] closing the pool failed: ${err.message}`);
    }
    clearTimeout(forced);
    exit(drained ? 0 : 1);
  };

  return (signal) => (started ??= drain(signal));
}

/**
 * HTTP handler for the daemon: `/health` answers 200 while running and 503 once
 * stopping.
 *
 * @param {{ isStopping: () => boolean, details: () => object }} deps
 */
export function createHealthHandler({ isStopping, details }) {
  return (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url !== "/health") {
      res.statusCode = 404;
      res.end("{}");
      return;
    }
    const stopping = isStopping();
    res.statusCode = stopping ? 503 : 200;
    res.end(
      JSON.stringify({ status: stopping ? "stopping" : "ok", ...details() }),
    );
  };
}
