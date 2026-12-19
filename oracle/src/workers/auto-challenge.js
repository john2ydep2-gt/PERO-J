import { createHash } from "node:crypto";
import {
  Address,
  Asset,
  Keypair,
  Networks,
  nativeToScVal,
} from "@stellar/stellar-sdk";
import { registry } from "../adapters/index.js";
import { evaluateConsensus } from "../consensus.js";
import { invokeMarketContract } from "../market-contract.js";
import { simulateRead } from "../lib/soroban.ts";

const DEFAULT_QUORUM = 3;
const DEFAULT_THRESHOLD = 0.66;
const DEFAULT_BATCH_SIZE = 20;

export async function inspectAndChallenge(
  market,
  thirdPartySubmission,
  verifiedResult,
) {
  if (thirdPartySubmission.outcome !== verifiedResult.outcome) {
    return {
      action: "CHALLENGE",
      marketId: market.id,
      expected: verifiedResult.outcome,
      submitted: thirdPartySubmission.outcome,
    };
  }
  return { action: "PASS" };
}

function getHotWalletPublicKey() {
  const configured = process.env.ORACLE_HOT_WALLET_PUBLIC_KEY?.trim();
  if (configured) {
    return configured;
  }
  const secret = process.env.ORACLE_HOT_WALLET_SECRET;
  if (!secret) {
    throw new Error(
      "ORACLE_HOT_WALLET_PUBLIC_KEY or ORACLE_HOT_WALLET_SECRET is required",
    );
  }
  return Keypair.fromSecret(secret).publicKey();
}

function getRequiredQuorum() {
  const quorum = Number(process.env.ORACLE_REQUIRED_QUORUM ?? DEFAULT_QUORUM);
  if (!Number.isInteger(quorum) || quorum < 1) {
    throw new RangeError("ORACLE_REQUIRED_QUORUM must be a positive integer");
  }
  return quorum;
}

async function getAdapterResults(market, adapters) {
  return Promise.all(
    adapters.resolve(market).map(async (adapter) => {
      try {
        const outcome = await adapter.resolve(market.params);
        if (typeof outcome !== "boolean") {
          return {
            source: adapter.name,
            errored: true,
            error: "adapter returned a non-boolean outcome",
          };
        }
        return { source: adapter.name, outcome };
      } catch (error) {
        return {
          source: adapter.name,
          errored: true,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
}

async function getRequiredBond(marketId) {
  const contractId = process.env.PERO_MARKET_CONTRACT_ID;
  if (!contractId) {
    throw new Error("PERO_MARKET_CONTRACT_ID is required");
  }
  const value = await simulateRead(
    contractId,
    "required_bond",
    nativeToScVal(true, { type: "bool" }),
  );
  const bond = BigInt(value);
  if (bond <= 0n) {
    throw new Error(
      `required_bond(true) returned an invalid amount for market ${marketId}`,
    );
  }
  return bond;
}

async function getSpendableBalance(publicKey) {
  const passphrase = process.env.NETWORK_PASSPHRASE || Networks.TESTNET;
  const tokenContract = Asset.native().contractId(passphrase);
  const balance = await simulateRead(
    tokenContract,
    "balance",
    new Address(publicKey).toScVal(),
  );
  if (typeof balance !== "bigint" || balance < 0n) {
    throw new Error(
      "Hot-wallet native token balance must be a non-negative i128",
    );
  }
  return balance;
}

async function writeAudit(db, submission, adapterResults, consensus) {
  const rawPayload = {
    submission: {
      id: String(submission.submission_id),
      market_id: submission.market_id,
      submitter: submission.submitter,
      outcome: submission.outcome,
    },
    adapter_results: adapterResults,
    consensus,
  };
  const serialized = JSON.stringify(rawPayload);
  const hash = createHash("sha256").update(serialized).digest("hex");
  await db.query(
    `INSERT INTO resolution_audit_logs
       (submission_id, market_id, adapter_name, raw_payload, payload_sha256, fetched_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, NOW())
     ON CONFLICT (submission_id) DO NOTHING`,
    [
      submission.submission_id,
      submission.market_id,
      "auto-challenge",
      serialized,
      hash,
    ],
  );
}

async function challengeSubmission(db, client, submission, deps) {
  const adapters = deps.adapters ?? registry;
  const results = await getAdapterResults(submission, adapters);
  const consensus = evaluateConsensus(
    results,
    deps.requiredQuorum ?? getRequiredQuorum(),
    deps.thresholdPct ?? DEFAULT_THRESHOLD,
  );
  if (!consensus.agreed) {
    return { action: "SKIPPED", reason: consensus.reason, consensus };
  }

  const verified = { outcome: consensus.outcome };
  const submittedOutcome = normalizeOutcome(submission.outcome);
  if (typeof submittedOutcome !== "boolean") {
    return {
      action: "SKIPPED",
      reason: "INVALID_SUBMISSION_OUTCOME",
      consensus,
    };
  }
  const decision = await inspectAndChallenge(
    submission,
    { outcome: submittedOutcome },
    verified,
  );
  if (decision.action !== "CHALLENGE") {
    return { action: "PASS", consensus };
  }

  await writeAudit(db, submission, results, consensus);
  const publicKey = deps.publicKey ?? getHotWalletPublicKey();
  const requiredBond = BigInt(
    deps.requiredBond
      ? await deps.requiredBond(submission.market_id)
      : await getRequiredBond(submission.market_id),
  );
  const balance = BigInt(
    deps.balance
      ? await deps.balance(publicKey)
      : await getSpendableBalance(publicKey),
  );
  if (requiredBond <= 0n || balance < requiredBond) {
    return {
      action: "SKIPPED",
      reason: "INSUFFICIENT_BOND_BALANCE",
      requiredBond: requiredBond.toString(),
      balance: balance.toString(),
      consensus,
    };
  }

  const stillChallengeable = await client.query(
    `SELECT s.id
       FROM oracle_submissions s
       JOIN markets m ON m.id = s.market_id
      WHERE s.id = $1 AND s.status = 'pending' AND m.challenge_deadline > NOW()`,
    [submission.submission_id],
  );
  if (stillChallengeable.rowCount === 0) {
    return { action: "PASS", reason: "CHALLENGE_WINDOW_CLOSED", consensus };
  }

  const challenge =
    deps.challenge ??
    ((challenger, bond) =>
      invokeMarketContract("challenge_outcome", {
        challenger,
        bond: bond.toString(),
      }));
  await challenge(publicKey, requiredBond);
  await client.query(
    "UPDATE oracle_submissions SET status = 'disputed' WHERE id = $1 AND status = 'pending'",
    [submission.submission_id],
  );
  return {
    action: "CHALLENGE",
    marketId: submission.market_id,
    submissionId: submission.submission_id,
    expected: consensus.outcome,
    submitted: submittedOutcome,
    requiredBond: requiredBond.toString(),
    consensus,
  };
}

function normalizeOutcome(outcome) {
  if (outcome === true || outcome === "true") {
    return true;
  }
  if (outcome === false || outcome === "false") {
    return false;
  }
  return outcome;
}

/**
 * Verify open third-party submissions and challenge high-confidence conflicts.
 * A row lock is held through adapter verification and contract submission, so
 * concurrent worker ticks skip submissions already being processed.
 */
export async function pollAndChallengeSubmissions(db, deps = {}) {
  const publicKey = deps.publicKey ?? getHotWalletPublicKey();
  const batchSize = deps.batchSize ?? DEFAULT_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError("batchSize must be a positive integer");
  }
  const logger = deps.logger ?? console;
  const result = { challenged: 0, passed: 0, skipped: 0, failed: 0 };
  const seenIds = [];
  const seenMarkets = [];

  while (seenIds.length < batchSize) {
    const client = await db.connect();
    let submission;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT s.id AS submission_id, s.market_id, s.submitter, s.outcome,
                m.slug, m.category, m.params, m.challenge_deadline
           FROM oracle_submissions s
           JOIN markets m ON m.id = s.market_id
          WHERE s.status = 'pending'
            AND s.submitter <> $1
            AND m.challenge_deadline > NOW()
            AND NOT (s.id = ANY($2::bigint[]))
            AND NOT (m.id = ANY($3::text[]))
            AND NOT EXISTS (
              SELECT 1
                FROM oracle_submissions prior
               WHERE prior.market_id = s.market_id
                 AND prior.status = 'disputed'
            )
          ORDER BY m.challenge_deadline, s.id
          LIMIT $4
          FOR UPDATE OF s, m SKIP LOCKED`,
        [publicKey, seenIds, seenMarkets, batchSize - seenIds.length],
      );
      submission = rows[0];
      if (!submission) {
        await client.query("COMMIT");
        break;
      }
      seenIds.push(String(submission.submission_id));
      seenMarkets.push(String(submission.market_id));

      try {
        const outcome = await challengeSubmission(db, client, submission, {
          ...deps,
          publicKey,
        });
        await client.query("COMMIT");
        if (outcome.action === "CHALLENGE") {
          result.challenged++;
        } else if (outcome.action === "SKIPPED") {
          result.skipped++;
        } else {
          result.passed++;
        }
        logger.info?.("[auto-challenge] submission checked", outcome);
      } catch (error) {
        await client.query("ROLLBACK");
        result.failed++;
        logger.error?.(
          `[auto-challenge] submission ${submission.submission_id} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    } catch (error) {
      if (!submission) {
        await client.query("ROLLBACK");
        throw error;
      }
      result.failed++;
      logger.error?.(
        `[auto-challenge] submission ${submission.submission_id} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      client.release();
    }
  }

  return result;
}
