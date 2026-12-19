/**
 * N-of-M agreement gate over independent, fresh adapter results.
 *
 * Votes are arrays rather than object keys so boolean outcomes retain their
 * native type in audit records and downstream strict comparisons.
 *
 * @typedef {{ outcome: boolean|string, count: number, sources: string[] }} VoteTally
 * @typedef {{
 *   agreed: boolean,
 *   outcome?: boolean|string,
 *   reason?: string,
 *   votes: VoteTally[],
 *   sources: string[],
 *   dissenters: string[],
 *   confidence: number
 * }} ConsensusResult
 * @param {Array<{source?: string, adapter?: string, outcome?: boolean|string, stale?: boolean, errored?: boolean, error?: unknown, status?: string}>} results
 * @param {number} [requiredQuorum]
 * @param {number} [thresholdPct]
 * @returns {ConsensusResult}
 */
export function evaluateConsensus(
  results,
  requiredQuorum = 3,
  thresholdPct = 0.66,
) {
  const votes = new Map();
  const seenSources = new Set();
  const sources = [];

  for (const result of Array.isArray(results) ? results : []) {
    if (
      !result ||
      result.stale ||
      result.errored ||
      result.error ||
      result.status === "stale" ||
      result.status === "error" ||
      result.status === "errored" ||
      (typeof result.outcome !== "boolean" &&
        typeof result.outcome !== "string")
    ) {
      continue;
    }

    const sourceValue = result.source ?? result.adapter;
    if (
      sourceValue === undefined ||
      sourceValue === null ||
      String(sourceValue).trim() === ""
    ) {
      continue;
    }
    const source = String(sourceValue);
    if (seenSources.has(source)) {
      continue;
    }
    seenSources.add(source);
    sources.push(source);

    const vote = votes.get(result.outcome) ?? { count: 0, sources: [] };
    vote.count++;
    vote.sources.push(source);
    votes.set(result.outcome, vote);
  }

  const tallies = [...votes].map(([outcome, vote]) => ({
    outcome,
    count: vote.count,
    sources: vote.sources,
  }));
  const highestCount = tallies.length
    ? Math.max(...tallies.map(({ count }) => count))
    : 0;
  const leaders = tallies.filter(({ count }) => count === highestCount);
  const confidence = sources.length === 0 ? 0 : highestCount / sources.length;
  const details = { votes: tallies, sources, dissenters: [], confidence };

  if (sources.length < requiredQuorum) {
    return { agreed: false, reason: "QUORUM_NOT_MET", ...details };
  }

  if (leaders.length !== 1) {
    return { agreed: false, reason: "NO_MAJORITY_CONSENSUS", ...details };
  }

  const winner = leaders[0];
  const dissenters = sources.filter(
    (source) => !winner.sources.includes(source),
  );
  const resultDetails = { ...details, dissenters, confidence };
  if (confidence < thresholdPct) {
    return { agreed: false, reason: "NO_MAJORITY_CONSENSUS", ...resultDetails };
  }

  return { agreed: true, outcome: winner.outcome, ...resultDetails };
}
