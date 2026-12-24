import {
  Account,
  BASE_FEE,
  Contract,
  Networks,
  SorobanRpc,
  TransactionBuilder,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

const BACKEND_BASE_URL = import.meta.env.VITE_BACKEND_URL ?? '';
const SOROBAN_RPC_URL =
  import.meta.env.VITE_SOROBAN_RPC_URL ?? 'https://soroban-testnet.stellar.org';
const CONTRACT_ID = import.meta.env.VITE_CONTRACT_ID ?? '';
const NETWORK_PASSPHRASE = import.meta.env.VITE_NETWORK_PASSPHRASE || Networks.TESTNET;
const REQUEST_TIMEOUT_MS = 8000;
const SIMULATION_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

const FALLBACK_STATUSES = new Set([500, 502, 503, 504]);

export type DataSource = 'backend' | 'on-chain';

type FallbackListener = (source: DataSource) => void;

let currentSource: DataSource = 'backend';
const listeners = new Set<FallbackListener>();

function setSource(source: DataSource): void {
  if (currentSource === source) return;
  currentSource = source;
  listeners.forEach((listener) => listener(source));
}

export function getDataSource(): DataSource {
  return currentSource;
}

export function subscribeDataSource(listener: FallbackListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function withTimeout(signal?: AbortSignal): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

class BackendUnavailableError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Backend unavailable (${status})`);
    this.name = 'BackendUnavailableError';
    this.status = status;
  }
}

function isFallbackEligible(error: unknown): boolean {
  if (error instanceof BackendUnavailableError) {
    return FALLBACK_STATUSES.has(error.status);
  }
  if (error instanceof TypeError) return true;
  if (typeof error === 'object' && error !== null) {
    const name = (error as { name?: unknown }).name;
    return name === 'AbortError' || name === 'TypeError';
  }
  return false;
}

async function fetchBackend<T>(path: string, init?: RequestInit): Promise<T> {
  const { signal, clear } = withTimeout(init?.signal ?? undefined);
  const baseUrl = import.meta.env.VITE_BACKEND_URL ?? BACKEND_BASE_URL;
  try {
    const response = await fetch(`${baseUrl}${path}`, { ...init, signal });
    if (FALLBACK_STATUSES.has(response.status)) {
      throw new BackendUnavailableError(response.status);
    }
    if (!response.ok) {
      throw new Error(`Backend request failed (${response.status})`);
    }
    return (await response.json()) as T;
  } finally {
    clear();
  }
}

async function fetchOnChain<T>(method: string, args: unknown[] = []): Promise<T> {
  const contractId = import.meta.env.VITE_CONTRACT_ID ?? CONTRACT_ID;
  if (!contractId) {
    throw new Error('Contract ID is not configured (VITE_CONTRACT_ID).');
  }

  const rpcUrl = import.meta.env.VITE_SOROBAN_RPC_URL || SOROBAN_RPC_URL;
  const networkPassphrase =
    import.meta.env.VITE_NETWORK_PASSPHRASE || NETWORK_PASSPHRASE;
  const server = new SorobanRpc.Server(rpcUrl);
  const contract = new Contract(contractId);
  const account = new Account(SIMULATION_ACCOUNT, '0');
  const transaction = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(contract.call(method, ...(args as xdr.ScVal[])))
    .setTimeout(30)
    .build();

  const result = await server.simulateTransaction(transaction);
  if ('error' in result) {
    const message = (result as { error?: string }).error || 'Unknown simulation error';
    throw new Error(`Simulation failed: ${message}`);
  }

  const retval = (result as { result?: { retval?: xdr.ScVal } }).result?.retval;
  if (!retval) {
    throw new Error(`Simulation returned no result for ${method}`);
  }

  return scValToNative(retval) as T;
}

/**
 * Resilient fetch wrapper: tries the backend API first and transparently
 * falls back to querying contract state directly via Soroban RPC when the
 * backend returns 500/502/503/504, times out, or fails at the network layer.
 */
export async function apiFetch<T>(
  path: string,
  options: { init?: RequestInit; rpcMethod?: string; rpcArgs?: unknown[] } = {},
): Promise<T> {
  try {
    const data = await fetchBackend<T>(path, options.init);
    setSource('backend');
    return data;
  } catch (error) {
    if (!options.rpcMethod || !isFallbackEligible(error)) throw error;
    const data = await fetchOnChain<T>(options.rpcMethod, options.rpcArgs);
    setSource('on-chain');
    return data;
  }
}
