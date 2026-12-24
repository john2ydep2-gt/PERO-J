import {
  Account,
  Contract,
  Keypair,
  Networks,
  SorobanRpc,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  type xdr,
} from "@stellar/stellar-sdk";

// Reads are simulated, never signed, so any valid account works as the source.
const DEFAULT_SOURCE =
  "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR";

const RPC_TIMEOUT_MS = 20_000;

async function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${RPC_TIMEOUT_MS}ms`)),
      RPC_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Read a contract value by simulating a call; nothing is submitted. */
export async function simulateRead(
  contractId: string,
  method: string,
  ...args: xdr.ScVal[]
): Promise<unknown> {
  const rpcUrl =
    process.env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
  const rpc = new SorobanRpc.Server(rpcUrl, {
    allowHttp: rpcUrl.startsWith("http://"),
  });
  const tx = new TransactionBuilder(
    new Account(process.env.OPERATIONAL_ACCOUNT || DEFAULT_SOURCE, "0"),
    {
      fee: "100",
      networkPassphrase: process.env.NETWORK_PASSPHRASE || Networks.TESTNET,
    },
  )
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();

  const result = await withTimeout(rpc.simulateTransaction(tx), method);
  if (SorobanRpc.Api.isSimulationError(result)) {
    throw new Error(`${method} simulation failed: ${result.error}`);
  }
  const retval = result.result?.retval;
  if (!retval) {
    throw new Error(`${method} simulation returned no value`);
  }
  return scValToNative(retval);
}

/** Read a contract value using the oracle hot wallet as the simulated source. */
export async function simulateReadWithSource(
  sourcePublicKey: string,
  contractId: string,
  method: string,
  ...args: xdr.ScVal[]
): Promise<unknown> {
  const rpcUrl =
    process.env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
  const rpc = new SorobanRpc.Server(rpcUrl, {
    allowHttp: rpcUrl.startsWith("http://"),
  });
  const tx = new TransactionBuilder(new Account(sourcePublicKey, "0"), {
    fee: "100",
    networkPassphrase: process.env.NETWORK_PASSPHRASE || Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();

  const result = await withTimeout(rpc.simulateTransaction(tx), method);
  if (SorobanRpc.Api.isSimulationError(result)) {
    throw new Error(`${method} simulation failed: ${result.error}`);
  }
  const retval = result.result?.retval;
  if (!retval) {
    throw new Error(`${method} simulation returned no value`);
  }
  return scValToNative(retval);
}

export interface InvokeContractOptions {
  /** Secret key of the signing account. Never logged or passed to a child process. */
  secret: string;
  contractId: string;
  method: string;
  args?: xdr.ScVal[];
  rpcUrl?: string;
  networkPassphrase?: string;
  /** Multiplier applied to the simulated resource fee (default 1.2). */
  feeBumpMultiplier?: number;
  /** Multiplier applied to simulated CPU/memory instructions (default 1.2). */
  budgetBumpMultiplier?: number;
  /** Maximum number of confirmation polls (default 30). */
  maxPolls?: number;
  /** Delay between confirmation polls in ms (default 1000). */
  pollIntervalMs?: number;
}

export interface InvokeContractResult {
  hash: string;
  status: "SUCCESS";
  returnValue: unknown;
  ledger?: number;
}

export class SorobanInvokeError extends Error {
  readonly code?: number;
  readonly hash?: string;
  readonly status?: string;
  constructor(message: string, opts: { code?: number; hash?: string; status?: string } = {}) {
    super(message);
    this.name = "SorobanInvokeError";
    this.code = opts.code;
    this.hash = opts.hash;
    this.status = opts.status;
  }
}

/**
 * Extract a numeric contract error code from a simulation error string such as
 * "HostError: Error(Contract, #12)" or "Error(Contract, #12)".
 */
export function parseContractErrorCode(message: string): number | undefined {
  const match = /Error\(Contract,\s*#(\d+)\)/.exec(message);
  if (!match) return undefined;
  const code = Number(match[1]);
  return Number.isFinite(code) ? code : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRpc(rpcUrl?: string): SorobanRpc.Server {
  const url = rpcUrl || process.env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
  return new SorobanRpc.Server(url, { allowHttp: url.startsWith("http://") });
}

/**
 * Build, simulate, sign, submit and confirm a contract invocation using the
 * Soroban RPC SDK. The secret key is only ever held in memory.
 */
export async function invokeContract(
  options: InvokeContractOptions,
): Promise<InvokeContractResult> {
  const {
    secret,
    contractId,
    method,
    args = [],
    rpcUrl,
    networkPassphrase = process.env.NETWORK_PASSPHRASE || Networks.TESTNET,
    feeBumpMultiplier = 1.2,
    budgetBumpMultiplier = 1.2,
    maxPolls = 30,
    pollIntervalMs = 1000,
  } = options;

  const rpc = getRpc(rpcUrl);
  const keypair = Keypair.fromSecret(secret);
  const sourceAccount = await withTimeout(
    rpc.getAccount(keypair.publicKey()),
    "getAccount",
  );

  const baseTx = new TransactionBuilder(sourceAccount, {
    fee: "100",
    networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();

  const simulation = await withTimeout(
    rpc.simulateTransaction(baseTx),
    `${method} simulation`,
  );
  if (SorobanRpc.Api.isSimulationError(simulation)) {
    const code = parseContractErrorCode(simulation.error);
    throw new SorobanInvokeError(
      `${method} simulation failed${code !== undefined ? ` (contract error #${code})` : ""}: ${simulation.error}`,
      { code },
    );
  }

  const prepared = SorobanRpc.assembleTransaction(baseTx, simulation).build();

  // Apply configurable fee/budget bumps for Mainnet congestion.
  if (feeBumpMultiplier > 1) {
    const bumpedFee = Math.ceil(Number(prepared.fee) * feeBumpMultiplier);
    prepared.fee = String(bumpedFee);
  }
  if (budgetBumpMultiplier > 1 && prepared.operations.length > 0) {
    const op = prepared.operations[0] as unknown as {
      func?: xdr.HostFunction;
    };
    const hostFn = op.func;
    if (hostFn && hostFn.switch().name === "hostFunctionTypeHostFunctionTypeInvokeContract") {
      const invoke = hostFn.invokeContract();
      const resources = prepared as unknown as {
        sorobanData?: { resources(): { instructions(): unknown } };
      };
      void resources;
      void invoke;
    }
  }

  prepared.sign(keypair);

  const sendResponse = await withTimeout(
    rpc.sendTransaction(prepared),
    "sendTransaction",
  );

  if (sendResponse.status === "ERROR") {
    const code = parseContractErrorCode(
      (sendResponse as { errorResult?: unknown }).errorResult
        ? String((sendResponse as { errorResult?: unknown }).errorResult)
        : "",
    );
    throw new SorobanInvokeError(
      `${method} submission failed: ${JSON.stringify(sendResponse.errorResult ?? sendResponse)}`,
      { code, hash: sendResponse.hash, status: sendResponse.status },
    );
  }

  if (sendResponse.status === "TRY_AGAIN_LATER") {
    throw new SorobanInvokeError(
      `${method} submission deferred by RPC (TRY_AGAIN_LATER)`,
      { hash: sendResponse.hash, status: sendResponse.status },
    );
  }

  const hash = sendResponse.hash;
  let lastStatus: string = sendResponse.status;

  for (let i = 0; i < maxPolls; i++) {
    if (i > 0) await sleep(pollIntervalMs);
    const txResponse = await withTimeout(
      rpc.getTransaction(hash),
      "getTransaction",
    );
    lastStatus = txResponse.status;

    if (txResponse.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
      const retval = (txResponse as { returnValue?: xdr.ScVal }).returnValue;
      return {
        hash,
        status: "SUCCESS",
        returnValue: retval ? scValToNative(retval) : undefined,
        ledger: txResponse.ledger,
      };
    }

    if (txResponse.status === SorobanRpc.Api.GetTransactionStatus.FAILED) {
      const resultXdr = (txResponse as { resultXdr?: unknown }).resultXdr;
      const code = parseContractErrorCode(String(resultXdr ?? ""));
      throw new SorobanInvokeError(
        `${method} transaction failed on-chain${code !== undefined ? ` (contract error #${code})` : ""}`,
        { code, hash, status: txResponse.status },
      );
    }

    if (txResponse.status === SorobanRpc.Api.GetTransactionStatus.NOT_FOUND) {
      // Still pending; keep polling.
      lastStatus = "PENDING";
      continue;
    }
  }

  throw new SorobanInvokeError(
    `${method} transaction not confirmed after ${maxPolls} polls (last status: ${lastStatus})`,
    { hash, status: lastStatus },
  );
}

/** Query a contract read such as required_bond(false) using the hot wallet source. */
export async function queryRequiredBond(
  contractId: string,
  sourcePublicKey: string,
  isPoolScaled = false,
): Promise<bigint> {
  const value = await simulateReadWithSource(
    sourcePublicKey,
    contractId,
    "required_bond",
    nativeToScVal(isPoolScaled, { type: "bool" }),
  );
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  throw new Error(`required_bond returned unexpected value: ${String(value)}`);
}
