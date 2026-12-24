import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Address,
  Networks,
  Transaction,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';

const rpcMock = vi.hoisted(() => ({
  constructorUrl: '',
  simulateTransaction: vi.fn(),
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();

  class MockServer {
    constructor(url: string) {
      rpcMock.constructorUrl = url;
    }

    simulateTransaction = (...args: unknown[]) => rpcMock.simulateTransaction(...args);
  }

  return {
    ...actual,
    SorobanRpc: {
      ...actual.SorobanRpc,
      Server: MockServer,
    },
  };
});

import { apiFetch, getDataSource, subscribeDataSource } from './api-client';

const CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

describe('api-client RPC fallback', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    rpcMock.constructorUrl = '';
    rpcMock.simulateTransaction.mockReset();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('VITE_CONTRACT_ID', CONTRACT_ID);
    vi.stubEnv('VITE_NETWORK_PASSPHRASE', Networks.TESTNET);
    vi.stubEnv('VITE_SOROBAN_RPC_URL', 'https://rpc.example');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('simulates a real Soroban transaction and decodes retval', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, 503));
    const retval = nativeToScVal('market_count', { type: 'symbol' });

    rpcMock.simulateTransaction.mockImplementation(async (tx: Transaction) => {
      expect(tx).toBeInstanceOf(Transaction);
      expect((tx as Transaction & { networkPassphrase: string }).networkPassphrase).toBe(
        Networks.TESTNET,
      );
      const operation = tx.operations[0] as unknown as {
        type: string;
        func: {
          invokeContract(): {
            functionName(): string;
            contractAddress(): xdr.ScAddress;
            args(): xdr.ScVal[];
          };
        };
      };
      expect(operation.type).toBe('invokeHostFunction');
      const invoke = operation.func.invokeContract();
      expect(Address.fromScAddress(invoke.contractAddress()).toString()).toBe(CONTRACT_ID);
      expect(invoke.functionName()).toBe('get_count');
      expect(invoke.args()).toHaveLength(1);
      return { result: { retval } };
    });

    const result = await apiFetch<string>('/stats', {
      rpcMethod: 'get_count',
      rpcArgs: [nativeToScVal('seed')],
    });

    expect(result).toBe('market_count');
    expect(rpcMock.constructorUrl).toBe('https://rpc.example');
    expect(rpcMock.simulateTransaction).toHaveBeenCalledTimes(1);
  });

  it.each([400, 401, 403, 404])(
    'propagates HTTP %i without triggering RPC fallback',
    async (status) => {
      fetchMock.mockResolvedValue(jsonResponse({}, status));

      await expect(
        apiFetch('/restricted', { rpcMethod: 'get_count' }),
      ).rejects.toThrow(`Backend request failed (${status})`);
      expect(rpcMock.simulateTransaction).not.toHaveBeenCalled();
    },
  );

  it.each([500, 502, 503, 504])('falls back to RPC on HTTP %i', async (status) => {
    fetchMock.mockResolvedValue(jsonResponse({}, status));
    rpcMock.simulateTransaction.mockResolvedValue({
      result: { retval: nativeToScVal(7, { type: 'u32' }) },
    });

    await expect(apiFetch<number>('/stats', { rpcMethod: 'get_count' })).resolves.toBe(7);
    expect(rpcMock.simulateTransaction).toHaveBeenCalledTimes(1);
  });

  it('falls back on network TypeError', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    rpcMock.simulateTransaction.mockResolvedValue({
      result: { retval: nativeToScVal('ok') },
    });

    await expect(apiFetch<string>('/stats', { rpcMethod: 'get_count' })).resolves.toBe('ok');
    expect(rpcMock.simulateTransaction).toHaveBeenCalledTimes(1);
  });

  it('falls back on timeout AbortError', async () => {
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    fetchMock.mockRejectedValue(abortError);
    rpcMock.simulateTransaction.mockResolvedValue({
      result: { retval: nativeToScVal('ok') },
    });

    await expect(apiFetch<string>('/stats', { rpcMethod: 'get_count' })).resolves.toBe('ok');
    expect(rpcMock.simulateTransaction).toHaveBeenCalledTimes(1);
  });

  it('throws simulation errors', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, 503));
    rpcMock.simulateTransaction.mockResolvedValue({ error: 'host trap' });

    await expect(apiFetch('/stats', { rpcMethod: 'get_count' })).rejects.toThrow(
      'Simulation failed: host trap',
    );
  });

  it('switches data source between on-chain and backend on recovery', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
    await apiFetch('/reset');

    const listener = vi.fn();
    const unsubscribe = subscribeDataSource(listener);

    fetchMock.mockResolvedValueOnce(jsonResponse({}, 503));
    rpcMock.simulateTransaction.mockResolvedValueOnce({
      result: { retval: nativeToScVal('from-rpc') },
    });
    await expect(apiFetch<string>('/stats', { rpcMethod: 'get_count' })).resolves.toBe(
      'from-rpc',
    );
    expect(getDataSource()).toBe('on-chain');

    fetchMock.mockResolvedValueOnce(jsonResponse({ value: 'from-backend' }));
    await expect(apiFetch<{ value: string }>('/stats')).resolves.toEqual({
      value: 'from-backend',
    });
    expect(getDataSource()).toBe('backend');
    expect(listener).toHaveBeenCalledWith('on-chain');
    expect(listener).toHaveBeenLastCalledWith('backend');

    unsubscribe();
  });
});
