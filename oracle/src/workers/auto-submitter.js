import { registry } from "../adapters/index.js";
import { challengeWindowSeconds } from "../challenge-window.js";
import { invokeMarketContract, queryMarketContract } from "../market-contract.js";
import { recordResolutionAudit } from "../audit.js";

/** A market stuck in `submitting` longer than this is considered abandoned. */
export const CLAIM_LEASE = "2 minutes";

/** Base delay for exponential retry backoff (doubles per failed attempt). */
export const RETRY_BASE_SECONDS = 15;

/** Upper bound on retry backoff so markets are still retried eventually. */
export const RETRY_MAX_SECONDS = 60 * 60;

/**
 * Parse and validate the configured fallback bond amount. Returns a positive
 * integer string, or throws when the value is missing or malformed.
 *
 * @param {string | undefined} [raw]
 * @returns {string}
 */
export function parseBondAmount(raw = process.env.ORACLE_BOND_AMOUNT) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    throw new Error("ORACLE_BOND_AMOUNT is not configured");
  }
  const value = String(raw).trim();
  if (!/^\d+$/.test(value) || BigInt(value) <= 0n) {
    throw new Error(`ORACLE_BOND_AMOUNT must be a positive integer, got "${raw}"`);
  }
  return value;
}

/**
 * Compute the exponential backoff delay (in seconds) for a given retry count.
 *
 * @param {number} retryCount
 * @returns {number}
 */
export function retryDelaySeconds(retryCount) {
  const attempt = Math.max(0, Number(retryCount) || 0);
  const delay = RETRY_BASE_SECONDS * 2 ** attempt;
  return Math.min(delay, RETRY_MAX_SECONDS);
}

/**
 * Query every adapter the registry maps to the market and require unanimous
 * agreement. Any adapter failure or disagreement throws, aborting submission.
 *
 * @param {{ id: string, slug?: string, category?: string, params: object }} market
 * @param {{ resolve: Function }} [adapters]
 * @returns {Promise<boolean>}
 */
export async function determineOutcome(market, adapters = registry) {
  const outcomes = await Promise.all(
    adapters.resolve(market).map((adapter) => adapter.resolve(market.params)),
  );
  if (outcomes.some((outcome) => typeof outcome !== "boolean")) {
    throw new Error(`adapter returned a non-boolean outcome for market ${market.id}`);
  }
  if (new Set(outcomes).size !== 1) {
    throw new Error(
      `adapters disagree for market ${market.id}: ${outcomes.join(",")}`,
    );
  }
  return outcomes[0];
}

/**
 * Resolve the bond required for submission. Prefers the dynamic on-chain
 * `required_bond(false)` value and falls back to a validated
 * `ORACLE_BOND_AMOUNT` when the contract query is unavailable.
 *
 * @param {{ queryContract?: Function }} [deps]
 * @returns {Promise<string>}
 */
export async function resolveRequiredBond(deps = {}) {
  const queryContract = deps.queryContract ?? queryMarketContract;
  try {
    const result = await queryContract("required_bond", { is_private: "false" });
    const raw = typeof result === "object" && result !== null
      ? result.required_bond ?? result.bond ?? result
      : result;
    const value = String(raw ?? "").trim();
    if (/^\d+$/.test(value) && BigInt(value) > 0n) {
      return value;
    }
  } catch (err) {
    console.warn(
      `[auto-submitter] required_bond query failed, falling back to ORACLE_BOND_AMOUNT: ${err.message}`,
    );
  }
  return parseBondAmount();
}

/**
 * Verify the hot wallet holds at least `bond` spendable balance before
 * submitting. Throws when the balance is insufficient.
 *
 * @param {string} bond
 * @param {{ getBalance?: Function }} [deps]
 */
export async function assertSufficientBalance(bond, deps = {}) {
  const getBalance = deps.getBalance;
  if (typeof getBalance !== "function") {
    return;
  }
  const balance = BigInt(String(await getBalance()).trim());
  if (balance < BigInt(bond)) {
    throw new Error(
      `hot wallet balance ${balance} is below required bond ${bond}`,
    );
  }
}

/**
 * Call Soroban `submit_outcome` using the protocol hot wallet, attaching the
 * dynamically queried submitter bond (falling back to a validated
 * `ORACLE_BOND_AMOUNT`).
 *
 * @param {string} marketId
 * @param {boolean} outcome
 * @param {{ queryContract?: Function, getBalance?: Function }} [deps]
 */
export async function submitOutcomeOnChain(marketId, outcome, deps = {}) {
  const bond = await resolveRequiredBond(deps);
  await assertSufficientBalance(bond, deps);
  await invokeMarketContract("submit_outcome", {
    market_id: marketId,
    outcome: String(outcome),
    bond,
  });
}

/**
 * Reclaim markets stranded in `submitting` past the claim lease so a crashed
 * worker cannot block them forever.
 *
 * @param {{ query: Function }} db
 * @returns {Promise<number>} number of reclaimed rows
 */
export async function reclaimStaleClaims(db) {
  const result = await db.query(
    `UPDATE markets
        SET status = 'open'
      WHERE status = 'submitting'
        AND COALESCE(claimed_at, updated_at, NOW()) < NOW() - $1::interval
      RETURNING id`,
    [CLAIM_LEASE],
  );
  if (result.rowCount > 0) {
    console.warn(
      `[auto-submitter] reclaimed ${result.rowCount} stale submitting market(s)`,
    );
  }
  return result.rowCount ?? 0;
}

/**
 * Claim an expired open market, determine its outcome, and submit it on-chain.
 * The market is released back to `open` on any failure so it is retried on the
 * next poll; nothing is submitted when external data cannot be fetched.
 * Failures increment `retry_count` and schedule `next_attempt_at` with
 * exponential backoff so persistently failing markets are skipped until due.
 *
 * @param {{ query: Function }} db
 * @param {{ id: string, slug?: string, category?: string, params: object }} market
 * @param {{ determine?: Function, submit?: Function, canResolve?: () => Promise<boolean>, queryContract?: Function, getBalance?: Function }} [deps]
 * @returns {Promise<boolean>} true when an outcome was submitted
 */
export async function submitExpiredMarket(db, market, deps = {}) {
  const determine = deps.determine ?? determineOutcome;
  const submit = deps.submit ?? submitOutcomeOnChain;
  const canResolve = deps.canResolve ?? (async () => true);

  const claim = await db.query(
    `UPDATE markets
        SET status = 'submitting', claimed_at = NOW()
      WHERE id = $1
        AND status = 'open'
        AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
      RETURNING id`,
    [market.id],
  );
  if (claim.rowCount === 0) {
    return false;
  }

  try {
    const outcome = await determine(market);
    // Re-checked here because fetching the outcome can take several seconds.
    if (!(await canResolve())) {
      throw new Error("automated resolution halted by bond escrow audit");
    }
    if (process.env.ORACLE_DRY_RUN === "true") {
      console.info(JSON.stringify({ event: "oracle_dry_run", dry_run: true, market_id: market.id, outcome }));
      await db.query("UPDATE markets SET status = 'open' WHERE id = $1", [market.id]);
      return false;
    }
    await submit(market.id, outcome);
    await db.query(
      `UPDATE markets
          SET status = 'submitted',
              challenge_deadline = NOW() + make_interval(secs => $2),
              retry_count = 0,
              next_attempt_at = NULL
        WHERE id = $1`,
      [market.id, challengeWindowSeconds()],
    );
    return true;
  } catch (err) {
    const retryCount = Number(market.retry_count ?? 0) + 1;
    const delay = retryDelaySeconds(retryCount);
    await db.query(
      `UPDATE markets
          SET status = 'open',
              retry_count = $2,
              next_attempt_at = NOW() + make_interval(secs => $3)
        WHERE id = $1`,
      [market.id, retryCount, delay],
    );
    console.error(
      `[auto-submitter] market ${market.id} not submitted (attempt ${retryCount}, retry in ${delay}s): ${err.message}`,
    );
    return false;
  }
}
