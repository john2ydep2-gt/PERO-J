import {
  Address,
  Contract,
  Keypair,
  Networks,
  SorobanRpc,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
} from "@stellar/stellar-sdk";

const DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org";
const DEFAULT_NETWORK_PASSPHRASE = Networks.TESTNET;
const DEFAULT_FEE_BUMP_MULTIPLIER = 1.5;
const DEFAULT_BUDGET_BUMP_MULTIPLIER = 1.5;
const DEFAULT_CONFIRM_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const MAX_POLL_INTERVAL_MS = 5_000;

let queue = Promise.resolve();

/**
 * Invoke the market contract with the oracle worker key. Calls are serialized:
 * concurrent transactions from one account would collide on sequence number.
 *
 * The hot-wallet secret is only ever used locally to sign the transaction; it is
 * never passed to a child process or included in error messages.
 *
 * @param {string} fn
 * @param {Record<string, string>} args
 * @param {{ server?: SorobanRpc.Server, sleep?: (ms: number) => Promise<void> }} [deps]
 * @returns {Promise<unknown>}
 */
export function invokeMarketContract(fn, args, deps = {}) {
  const run = queue.then(() => invoke(fn, args, deps));
  queue = run.catch(() => {});
  return run;
}

async function invoke(fn, args, deps) {
  const contractId = process.env.PERO_MARKET_CONTRACT_ID;
  const secret = process.env.ORACLE_HOT_WALLET_SECRET;
  if (!contractId || !secret) {
    throw new Error("PERO_MARKET_CONTRACT_ID and ORACLE_HOT_WALLET_SECRET are required");
  }

  const rpcUrl = process.env.SOROBAN_RPC_URL || DEFAULT_RPC_URL;
  const networkPassphrase = process.env.NETWORK_PASSPHRASE || DEFAULT_NETWORK_PASSPHRASE;
  const feeBumpMultiplier = readMultiplier(
    process.env.SOROBAN_FEE_BUMP_MULTIPLIER,
    DEFAULT_FEE_BUMP_MULTIPLIER,
  );
  const budgetBumpMultiplier = readMultiplier(
    process.env.SOROBAN_BUDGET_BUMP_MULTIPLIER,
    DEFAULT_BUDGET_BUMP_MULTIPLIER,
  );
  const confirmTimeoutMs = readPositiveInt(
    process.env.SOROBAN_CONFIRM_TIMEOUT_MS,
    DEFAULT_CONFIRM_TIMEOUT_MS,
  );
  const pollIntervalMs = readPositiveInt(
    process.env.SOROBAN_POLL_INTERVAL_MS,
    DEFAULT_POLL_INTERVAL_MS,
  );

  const server = deps.server ?? new SorobanRpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  let keypair;
  try {
    keypair = Keypair.fromSecret(secret);
  } catch {
    throw new Error(`${fn} failed: ORACLE_HOT_WALLET_SECRET is not a valid Stellar secret key`);
  }

  const contract = new Contract(contractId);
  const scArgs = Object.entries(args).map(([name, value]) => nativeToScVal(value, { type: "string" }));
  const operation = contract.call(fn, ...scArgs);

  let account;
  try {
    account = await server.getAccount(keypair.publicKey());
  } catch (err) {
    throw new Error(`${fn} failed: unable to load source account (${describeError(err)})`);
  }

  const baseTx = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(30)
    .build();

  let prepared;
  try {
    prepared = await server.prepareTransaction(baseTx);
  } catch (err) {
    throw new Error(`${fn} failed: simulation error (${describeError(err)})`);
  }

  applyBumps(prepared, feeBumpMultiplier, budgetBumpMultiplier);
  prepared.sign(keypair);

  let sendResponse;
  try {
    sendResponse = await server.sendTransaction(prepared);
  } catch (err) {
    throw new Error(`${fn} failed: submission error (${describeError(err)})`);
  }

  const sendStatus = String(sendResponse?.status || "").toUpperCase();
  if (sendStatus === "ERROR") {
    throw new Error(`${fn} failed: ${formatSendError(sendResponse)}`);
  }
  if (sendStatus === "TRY_AGAIN_LATER") {
    // Node is congested; retry submission a bounded number of times.
    return retrySubmission({
      fn,
      server,
      transaction: prepared,
      initialResponse: sendResponse,
      sleep,
      pollIntervalMs,
      confirmTimeoutMs,
    });
  }

  const hash = sendResponse?.hash;
  if (!hash) {
    throw new Error(`${fn} failed: RPC did not return a transaction hash`);
  }

  return pollForResult({ fn, server, hash, sleep, pollIntervalMs, confirmTimeoutMs });
}

async function retrySubmission({
  fn,
  server,
  transaction,
  initialResponse,
  sleep,
  pollIntervalMs,
  confirmTimeoutMs,
}) {
  const deadline = Date.now() + confirmTimeoutMs;
  let response = initialResponse;
  let attempt = 0;

  while (String(response?.status || "").toUpperCase() === "TRY_AGAIN_LATER") {
    if (Date.now() >= deadline) {
      throw new Error(`${fn} failed: RPC kept returning TRY_AGAIN_LATER`);
    }
    attempt += 1;
    await sleep(Math.min(pollIntervalMs * attempt, MAX_POLL_INTERVAL_MS));
    try {
      response = await server.sendTransaction(transaction);
    } catch (err) {
      throw new Error(`${fn} failed: submission error (${describeError(err)})`);
    }
    const status = String(response?.status || "").toUpperCase();
    if (status === "ERROR") {
      throw new Error(`${fn} failed: ${formatSendError(response)}`);
    }
  }

  const hash = response?.hash;
  if (!hash) {
    throw new Error(`${fn} failed: RPC did not return a transaction hash`);
  }
  return pollForResult({ fn, server, hash, sleep, pollIntervalMs, confirmTimeoutMs });
}

async function pollForResult({ fn, server, hash, sleep, pollIntervalMs, confirmTimeoutMs }) {
  const deadline = Date.now() + confirmTimeoutMs;
  let attempt = 0;

  for (;;) {
    let result;
    try {
      result = await server.getTransaction(hash);
    } catch (err) {
      throw new Error(`${fn} failed: confirmation error (${describeError(err)})`);
    }

    const status = String(result?.status || "").toUpperCase();
    if (status === "SUCCESS") {
      return decodeResult(fn, result);
    }
    if (status === "FAILED") {
      throw new Error(`${fn} failed: ${formatFailedResult(fn, result)}`);
    }
    if (status === "TRY_AGAIN_LATER") {
      // Transient RPC condition; keep polling until the deadline.
    } else if (status !== "NOT_FOUND" && status !== "PENDING") {
      throw new Error(`${fn} failed: unexpected transaction status ${status || "UNKNOWN"}`);
    }

    if (Date.now() >= deadline) {
      throw new Error(`${fn} failed: timed out waiting for confirmation (last status ${status || "UNKNOWN"})`);
    }
    attempt += 1;
    await sleep(Math.min(pollIntervalMs * attempt, MAX_POLL_INTERVAL_MS));
  }
}

function decodeResult(fn, result) {
  const returnValue = result?.returnValue;
  if (returnValue === undefined || returnValue === null) {
    return undefined;
  }
  try {
    return scValToNative(returnValue);
  } catch (err) {
    throw new Error(`${fn} failed: unable to decode return value (${describeError(err)})`);
  }
}

function formatFailedResult(fn, result) {
  const code = extractContractErrorCode(result);
  if (code !== undefined) {
    return `contract error code ${code}`;
  }
  const detail = describeError(result?.resultXdr ?? result?.resultMetaXdr);
  return detail ? `transaction failed (${detail})` : "transaction failed";
}

function extractContractErrorCode(result) {
  const candidates = [result?.resultXdr, result?.resultMetaXdr];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const text = typeof candidate === "string" ? candidate : String(candidate);
    const match = text.match(/Error\(Contract,\s*#?(\d+)\)/);
    if (match) {
      return Number(match[1]);
    }
  }
  return undefined;
}

function formatSendError(response) {
  const code = extractContractErrorCode(response);
  if (code !== undefined) {
    return `contract error code ${code}`;
  }
  const detail = response?.errorResult
    ? describeError(response.errorResult)
    : describeError(response?.errorResultXdr ?? response?.status);
  return detail ? `submission rejected (${detail})` : "submission rejected";
}

function applyBumps(transaction, feeBumpMultiplier, budgetBumpMultiplier) {
  if (feeBumpMultiplier > 1 && transaction.fee !== undefined) {
    const baseFee = Number(transaction.fee);
    if (Number.isFinite(baseFee) && baseFee > 0) {
      transaction.fee = String(Math.ceil(baseFee * feeBumpMultiplier));
    }
  }
  const sorobanData = transaction.sorobanData;
  if (budgetBumpMultiplier > 1 && sorobanData?.resources) {
    const resources = sorobanData.resources;
    if (resources.instructions !== undefined) {
      resources.instructions = Math.ceil(Number(resources.instructions) * budgetBumpMultiplier);
    }
    if (resources.readBytes !== undefined) {
      resources.readBytes = Math.ceil(Number(resources.readBytes) * budgetBumpMultiplier);
    }
    if (resources.writeBytes !== undefined) {
      resources.writeBytes = Math.ceil(Number(resources.writeBytes) * budgetBumpMultiplier);
    }
  }
}

function readMultiplier(raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1) return fallback;
  return value;
}

function readPositiveInt(raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function describeError(err) {
  if (err === undefined || err === null) return "";
  if (typeof err === "string") return err.trim();
  if (err instanceof Error) return err.message.trim();
  if (typeof err === "object") {
    if (typeof err.message === "string") return err.message.trim();
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

// Re-exported for callers that need to build addresses from contract ids.
export { Address };
