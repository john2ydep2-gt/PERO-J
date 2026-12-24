/**
 * Slippage calculation and protection utilities for parimutuel prediction markets.
 *
 * Prevents sandwiching and unexpected payout loss when rapid odds fluctuations
 * occur between transaction creation and contract execution.
 */

export const SLIPPAGE_PRESETS = [0.5, 1, 2] as const;
export const DEFAULT_SLIPPAGE_TOLERANCE = 1; // 1%
export const MAX_SLIPPAGE_TOLERANCE = 50; // 50%
export const BASIS_POINTS_DIVISOR = 10000;
export const PRICE_IMPACT_WARNING_THRESHOLD = 5; // 5%
export const SLIPPAGE_STORAGE_KEY = "betslip.slippageTolerance";

/**
 * Calculate the minimum acceptable odds (in basis points) given current odds
 * and user-specified slippage tolerance percentage.
 *
 * @param currentOddsBps Current odds in basis points (e.g. 7000 for 70%)
 * @param slippageTolerancePercent Tolerance percentage (e.g. 0.5, 1, 2)
 * @returns Minimum acceptable odds in basis points (clamped to at least 1 bps)
 */
export function calculateMinOdds(
  currentOddsBps: number,
  slippageTolerancePercent: number
): number {
  if (currentOddsBps <= 0) return 1;
  const clampedTolerance = Math.max(0, Math.min(slippageTolerancePercent, 100));
  const minOdds = Math.floor(currentOddsBps * (1 - clampedTolerance / 100));
  return Math.max(1, Math.min(minOdds, currentOddsBps));
}

/**
 * Alias for calculateMinOdds, returning the minimum acceptable odds in basis points.
 */
export function computeMinAcceptableOdds(
  currentOddsBps: number,
  slippageTolerancePercent: number
): number {
  return calculateMinOdds(currentOddsBps, slippageTolerancePercent);
}

/**
 * Validate a user-supplied slippage tolerance percentage.
 * Returns the tolerance if valid, otherwise null.
 */
export function validateSlippageTolerance(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  if (value < 0 || value > MAX_SLIPPAGE_TOLERANCE) return null;
  return value;
}

/**
 * Compute the price impact (percentage odds shift) between pre-bet and post-bet odds.
 */
export function computePriceImpactPercent(
  preBetOddsBps: number,
  postBetOddsBps: number
): number {
  if (preBetOddsBps <= 0) return 0;
  return Math.abs((postBetOddsBps - preBetOddsBps) / preBetOddsBps) * 100;
}

/**
 * Returns true if the price impact exceeds the warning threshold (> 5%).
 */
export function isHighPriceImpact(priceImpactPercent: number): boolean {
  return priceImpactPercent > PRICE_IMPACT_WARNING_THRESHOLD;
}

/**
 * Load the persisted slippage tolerance from localStorage, falling back to the default.
 */
export function loadSlippageTolerance(): number {
  try {
    const raw = localStorage.getItem(SLIPPAGE_STORAGE_KEY);
    if (raw === null) return DEFAULT_SLIPPAGE_TOLERANCE;
    const parsed = Number(raw);
    const valid = validateSlippageTolerance(parsed);
    return valid === null ? DEFAULT_SLIPPAGE_TOLERANCE : valid;
  } catch {
    return DEFAULT_SLIPPAGE_TOLERANCE;
  }
}

/**
 * Persist the slippage tolerance to localStorage.
 */
export function saveSlippageTolerance(value: number): void {
  try {
    localStorage.setItem(SLIPPAGE_STORAGE_KEY, String(value));
  } catch {
    // Ignore storage failures (e.g. private mode / quota).
  }
}

/**
 * Format basis points into human-readable percentage (e.g. 7000 bps -> "70.00%").
 */
export function formatOddsPercentage(bps: number): string {
  const percent = bps / 100;
  return `${percent.toFixed(2)}%`;
}

/**
 * Format odds in basis points into payout multiplier (e.g. 7000 bps -> "1.43x").
 */
export function formatOddsMultiplier(bps: number): string {
  if (bps <= 0) return "0.00x";
  const multiplier = BASIS_POINTS_DIVISOR / bps;
  return `${multiplier.toFixed(2)}x`;
}

/**
 * Returns true if the selected slippage tolerance is high (> 10%), warning of sandwich risks.
 */
export function isHighSlippage(slippageTolerancePercent: number): boolean {
  return slippageTolerancePercent > 10;
}
