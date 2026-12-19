import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateConsensus } from "../src/consensus.js";

describe("evaluateConsensus", () => {
  it("preserves boolean outcomes and returns source-level audit tallies", () => {
    const result = evaluateConsensus(
      [
        { source: "a", outcome: true },
        { source: "b", outcome: true },
        { source: "c", outcome: false },
      ],
      3,
      0.66,
    );

    assert.equal(result.agreed, true);
    assert.equal(result.outcome, true);
    assert.equal(typeof result.outcome, "boolean");
    assert.deepEqual(result.votes, [
      { outcome: true, count: 2, sources: ["a", "b"] },
      { outcome: false, count: 1, sources: ["c"] },
    ]);
    assert.deepEqual(result.dissenters, ["c"]);
    assert.equal(result.confidence, 2 / 3);
  });

  it("counts duplicate adapter sources only once", () => {
    const result = evaluateConsensus(
      [
        { source: "a", outcome: true },
        { adapter: "a", outcome: true },
        { source: "b", outcome: true },
      ],
      3,
    );

    assert.equal(result.agreed, false);
    assert.equal(result.reason, "QUORUM_NOT_MET");
    assert.deepEqual(result.sources, ["a", "b"]);
  });

  it("rejects ties and quorum shortfalls", () => {
    const tie = evaluateConsensus(
      [
        { source: "a", outcome: true },
        { source: "b", outcome: false },
        { source: "c", outcome: true },
        { source: "d", outcome: false },
      ],
      4,
    );
    assert.equal(tie.agreed, false);
    assert.equal(tie.reason, "NO_MAJORITY_CONSENSUS");

    const shortfall = evaluateConsensus(
      [
        { source: "a", outcome: true },
        { source: "b", outcome: true },
      ],
      3,
    );
    assert.equal(shortfall.agreed, false);
    assert.equal(shortfall.reason, "QUORUM_NOT_MET");
    assert.equal(shortfall.confidence, 1);

    const anonymous = evaluateConsensus(
      [{ outcome: true }, { outcome: true }, { outcome: true }],
      3,
    );
    assert.equal(anonymous.agreed, false);
    assert.equal(anonymous.reason, "QUORUM_NOT_MET");
  });

  it("excludes stale and errored responses before applying quorum", () => {
    const result = evaluateConsensus(
      [
        { source: "a", outcome: true },
        { source: "b", outcome: true, stale: true },
        { source: "c", outcome: true, error: "provider failed" },
      ],
      2,
    );

    assert.equal(result.agreed, false);
    assert.equal(result.reason, "QUORUM_NOT_MET");
    assert.deepEqual(result.sources, ["a"]);
  });
});
