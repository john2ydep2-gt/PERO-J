import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockSendTransaction = vi.fn();
const mockGetTransaction = vi.fn();
const mockPrepareTransaction = vi.fn();
const mockSimulateTransaction = vi.fn();
const mockGetAccount = vi.fn();
const mockGetLatestLedger = vi.fn();

const mockServer = {
  prepareTransaction: mockPrepareTransaction,
  sendTransaction: mockSendTransaction,
  getTransaction: mockGetTransaction,
  simulateTransaction: mockSimulateTransaction,
  getAccount: mockGetAccount,
  getLatestLedger: mockGetLatestLedger,
};

vi.mock('@stellar/stellar-sdk', async () => {
  const actual = await vi.importActual<typeof import('@stellar/stellar-sdk')>(
    '@stellar/stellar-sdk',
  );
  return {
    ...actual,
    SorobanRpc: {
      ...actual.SorobanRpc,
      Server: vi.fn(() => mockServer),
    },
  };
});

// Track any child_process usage so we can assert the secret never leaks.
const execFileMock = vi.fn();
const spawnMock = vi.fn();
const execMock = vi.fn();

vi.mock('node:child_process', () => ({
  execFile: execFileMock,
  spawn: spawnMock,
  exec: execMock,
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TEST_SECRET = ['S', 'A'.repeat(55)].join(''); // shape-only placeholder, not a real key
const TEST_PUBLIC = 'G' + 'A'.repeat(55);

function makeFakeTx() {
  return {
    sign: vi.fn(),
    toXDR: vi.fn(() => 'AAAA_FAKE_XDR'),
    hash: vi.fn(() => Buffer.from('deadbeef', 'hex')),
    sequence: '1',
  };
}

function makeSuccessResult() {
  return {
    status: 'SUCCESS',
    returnValue: {
      // Soroban ScVal-ish shape; the implementation parses this.
      switch: () => 0,
      value: () => Buffer.from('ok'),
      toXDR: () => 'AAAA_OK',
    },
    ledger: 1234,
  };
}

function makeFailedResult(code = 1) {
  return {
    status: 'FAILED',
    resultXdr: `AAAA_FAILED_${code}`,
    ledger: 1234,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('market-contract invokeMarketContract (SDK path)', () => {
  let invokeMarketContract: (method: string, args?: unknown[]) => Promise<unknown>;
  let resetQueue: () => void;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();

    process.env.ORACLE_HOT_WALLET_SECRET = TEST_SECRET;
    process.env.SOROBAN_RPC_URL = 'https://rpc.example.invalid';
    process.env.MARKET_CONTRACT_ID = 'C' + 'A'.repeat(55);

    mockGetAccount.mockResolvedValue({ accountId: () => TEST_PUBLIC, sequenceNumber: () => '1' });
    mockPrepareTransaction.mockImplementation(async (tx: unknown) => tx);
    mockGetLatestLedger.mockResolvedValue({ sequence: 1000 });

    const mod = await import('../src/market-contract.js');
    invokeMarketContract = mod.invokeMarketContract;
    resetQueue = (mod as { __resetQueue?: () => void }).__resetQueue ?? (() => {});
    resetQueue();
  });

  afterEach(() => {
    delete process.env.ORACLE_HOT_WALLET_SECRET;
    delete process.env.SOROBAN_RPC_URL;
    delete process.env.MARKET_CONTRACT_ID;
  });

  it('never passes the hot wallet secret to any child process', async () => {
    mockSendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'abc123' });
    mockGetTransaction.mockResolvedValue(makeSuccessResult());

    await invokeMarketContract('report_price', [1, 2, 3]);

    expect(execFileMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(execMock).not.toHaveBeenCalled();

    const allCalls = [
      ...execFileMock.mock.calls,
      ...spawnMock.mock.calls,
      ...execMock.mock.calls,
    ];
    const serialized = JSON.stringify(allCalls);
    expect(serialized).not.toContain(TEST_SECRET);
  });

  it('builds, simulates, signs, submits and confirms a SUCCESS transaction', async () => {
    const fakeTx = makeFakeTx();
    mockPrepareTransaction.mockResolvedValue(fakeTx);
    mockSendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'hash-success' });
    mockGetTransaction.mockResolvedValue(makeSuccessResult());

    const result = await invokeMarketContract('report_price', [42]);

    expect(mockPrepareTransaction).toHaveBeenCalledTimes(1);
    expect(fakeTx.sign).toHaveBeenCalledTimes(1);
    expect(mockSendTransaction).toHaveBeenCalledTimes(1);
    expect(mockGetTransaction).toHaveBeenCalledWith('hash-success');
    expect(result).toBeDefined();
  });

  it('handles PENDING responses by polling getTransaction until SUCCESS', async () => {
    const fakeTx = makeFakeTx();
    mockPrepareTransaction.mockResolvedValue(fakeTx);
    mockSendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'hash-pending' });

    mockGetTransaction
      .mockResolvedValueOnce({ status: 'NOT_FOUND' })
      .mockResolvedValueOnce({ status: 'NOT_FOUND' })
      .mockResolvedValueOnce(makeSuccessResult());

    const result = await invokeMarketContract('report_price', [7]);

    expect(mockGetTransaction).toHaveBeenCalledTimes(3);
    expect(result).toBeDefined();
  });

  it('throws a parsed contract error on FAILED status', async () => {
    const fakeTx = makeFakeTx();
    mockPrepareTransaction.mockResolvedValue(fakeTx);
    mockSendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'hash-failed' });
    mockGetTransaction.mockResolvedValue(makeFailedResult(5));

    await expect(invokeMarketContract('report_price', [1])).rejects.toThrow(/5|FAILED|contract/i);
  });

  it('retries on TRY_AGAIN_LATER from sendTransaction', async () => {
    const fakeTx = makeFakeTx();
    mockPrepareTransaction.mockResolvedValue(fakeTx);

    mockSendTransaction
      .mockResolvedValueOnce({ status: 'TRY_AGAIN_LATER' })
      .mockResolvedValueOnce({ status: 'PENDING', hash: 'hash-retry' });

    mockGetTransaction.mockResolvedValue(makeSuccessResult());

    const result = await invokeMarketContract('report_price', [9]);

    expect(mockSendTransaction).toHaveBeenCalledTimes(2);
    expect(result).toBeDefined();
  });

  it('serializes concurrent invocations so sequence numbers never collide', async () => {
    const order: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    mockPrepareTransaction.mockImplementation(async (tx: unknown) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push('prepare');
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return tx;
    });

    mockSendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'h' });
    mockGetTransaction.mockResolvedValue(makeSuccessResult());

    await Promise.all([
      invokeMarketContract('report_price', [1]),
      invokeMarketContract('report_price', [2]),
      invokeMarketContract('report_price', [3]),
    ]);

    expect(maxInFlight).toBe(1);
    expect(order.length).toBe(3);
  });

  it('parses contract error codes from simulation failures', async () => {
    const fakeTx = makeFakeTx();
    mockPrepareTransaction.mockRejectedValue(
      Object.assign(new Error('simulation failed'), {
        code: 123,
        resultXdr: 'AAAA_SIM_FAIL',
      }),
    );

    await expect(invokeMarketContract('report_price', [1])).rejects.toThrow();
  });
});