import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pollAndChallengeSubmissions } from "../src/workers/auto-challenge.js";

function createDb({
  submission = true,
  status = "pending",
  submitter = "GTHIRD",
  sameMarketSubmission = false,
} = {}) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const candidate = {
    submission_id: "17",
    market_id: "market-1",
    submitter,
    outcome: "false",
    slug: "crypto-market",
    category: "crypto",
    params: { symbol: "XLMUSD", threshold: 1 },
    challenge_deadline: new Date(Date.now() + 60_000),
  };
  const candidates = [
    candidate,
    ...(sameMarketSubmission
      ? [{ ...candidate, submission_id: "18" }]
      : []),
  ];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (
        sql.includes("FROM oracle_submissions s") &&
        sql.includes("FOR UPDATE")
      ) {
        const seen = params[1] as string[];
        const seenMarkets = params[2] as string[];
        const next = candidates.find(
          (item) =>
            submission &&
            status === "pending" &&
            item.submitter !== params[0] &&
            !seen.includes(item.submission_id) &&
            !seenMarkets.includes(item.market_id),
        );
        return {
          rows: next ? [next] : [],
          rowCount: next ? 1 : 0,
        };
      }
      if (
        sql.includes("SELECT s.id") &&
        sql.includes("challenge_deadline > NOW()")
      ) {
        return { rows: [{ id: "17" }], rowCount: 1 };
      }
      if (sql.startsWith("UPDATE oracle_submissions")) {
        status = "disputed";
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  return {
    calls,
    client,
    get status() {
      return status;
    },
    async connect() {
      return client;
    },
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows: [], rowCount: 1 };
    },
  };
}

function adapters(outcome: boolean) {
  return {
    resolve: () =>
      ["a", "b", "c"].map((name) => ({
        name,
        resolve: async () => outcome,
      })),
  };
}

const quietLogger = { info() {}, error() {} };

describe("pollAndChallengeSubmissions", () => {
  it("passes when adapter consensus matches the third-party submission", async () => {
    const db = createDb();
    const result = await pollAndChallengeSubmissions(db, {
      publicKey: "GORACLE",
      adapters: adapters(false),
      logger: quietLogger,
    });

    assert.equal(result.passed, 1);
    assert.equal(result.challenged, 0);
    assert.equal(
      db.calls.some(({ sql }) => sql.includes("resolution_audit_logs")),
      false,
    );
  });

  it("skips submissions when adapters cannot reach quorum", async () => {
    const db = createDb();
    let challengeCalled = false;
    const result = await pollAndChallengeSubmissions(db, {
      publicKey: "GORACLE",
      adapters: {
        resolve: () =>
          ["a", "b"].map((name, index) => ({
            name,
            resolve: async () => index === 0,
          })),
      },
      challenge: async () => {
        challengeCalled = true;
      },
      logger: quietLogger,
    });

    assert.equal(result.skipped, 1);
    assert.equal(result.passed, 0);
    assert.equal(challengeCalled, false);
    assert.equal(
      db.calls.some(({ sql }) => sql.includes("resolution_audit_logs")),
      false,
    );
  });

  it("challenges a conflicting submission using the dynamic bond and records audit evidence", async () => {
    const db = createDb();
    const challenges: unknown[][] = [];
    const result = await pollAndChallengeSubmissions(db, {
      publicKey: "GORACLE",
      adapters: adapters(true),
      requiredBond: async () => 250n,
      balance: async () => 500n,
      challenge: async (...args: unknown[]) => void challenges.push(args),
      logger: quietLogger,
    });

    assert.equal(result.challenged, 1);
    assert.deepEqual(challenges, [["GORACLE", 250n]]);
    assert.equal(db.status, "disputed");
    const audit = db.calls.find(({ sql }) =>
      sql.includes("resolution_audit_logs"),
    );
    assert.ok(audit);
    const payload = JSON.parse(String(audit.params[3]));
    assert.equal(payload.consensus.outcome, true);
    assert.deepEqual(payload.consensus.dissenters, []);
    assert.equal(audit.params[4]?.toString().length, 64);
  });

  it("challenges at most one submission for a market per poll", async () => {
    const db = createDb({ sameMarketSubmission: true });
    const challenges: unknown[][] = [];
    const result = await pollAndChallengeSubmissions(db, {
      publicKey: "GORACLE",
      adapters: adapters(true),
      requiredBond: async () => 250n,
      balance: async () => 500n,
      challenge: async (...args: unknown[]) => void challenges.push(args),
      logger: quietLogger,
    });

    assert.equal(result.challenged, 1);
    assert.equal(challenges.length, 1);
    assert.ok(
      db.calls.some(
        ({ sql }) =>
          sql.includes("FOR UPDATE OF s, m SKIP LOCKED") &&
          sql.includes("prior.status = 'disputed'"),
      ),
    );
  });

  it("does not process expired submissions", async () => {
    const db = createDb({ submission: false });
    const result = await pollAndChallengeSubmissions(db, {
      publicKey: "GORACLE",
      adapters: adapters(true),
      logger: quietLogger,
    });

    assert.equal(result.challenged, 0);
    assert.equal(result.passed, 0);
    assert.equal(
      db.calls.some(({ sql }) => sql.includes("challenge_outcome")),
      false,
    );
  });

  it("ignores submissions made by the Oracle hot wallet", async () => {
    const db = createDb({ submitter: "GORACLE" });
    const result = await pollAndChallengeSubmissions(db, {
      publicKey: "GORACLE",
      adapters: adapters(true),
      logger: quietLogger,
    });

    assert.equal(result.challenged, 0);
    assert.equal(result.passed, 0);
    assert.ok(
      db.calls.some(
        ({ sql }) =>
          sql.includes("s.submitter <> $1") && sql.includes("SKIP LOCKED"),
      ),
    );
  });

  it("leaves a conflicting submission pending when the wallet cannot cover the bond", async () => {
    const db = createDb();
    let challengeCalled = false;
    const result = await pollAndChallengeSubmissions(db, {
      publicKey: "GORACLE",
      adapters: adapters(true),
      requiredBond: async () => 250n,
      balance: async () => 249n,
      challenge: async () => {
        challengeCalled = true;
      },
      logger: quietLogger,
    });

    assert.equal(result.skipped, 1);
    assert.equal(challengeCalled, false);
    assert.equal(db.status, "pending");
    assert.ok(
      db.calls.some(({ sql }) => sql.includes("resolution_audit_logs")),
    );
  });
});
