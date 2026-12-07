// @ts-nocheck test suite
/**
 * TRON history fetch (lib/tron.ts fetchTronTransactions and the full export):
 * the vault's events are paged independently of — and deeper than — the
 * transfer sources, so a genuine outgoing send is never dropped as "spoofed"
 * just because its `Executed` event fell outside a too-short events window.
 *
 * A fake TronGrid serves each list with `limit` + `meta.fingerprint` paging,
 * exactly as the real one: only axios is mocked.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const m = vi.hoisted(() => ({ get: vi.fn(), calls: [] }));
vi.mock('axios', () => ({ default: { get: m.get, post: vi.fn() } }));
vi.mock('localforage', () => ({
  default: { getItem: async () => null, setItem: async () => null },
}));

import {
  TRON_HTTP_TIMEOUT_MS,
  fetchTronTransactions,
} from '../../src/lib/tron';
import {
  fetchAllAddressTransactions,
  fetchDataForCSV,
} from '../../src/lib/transactions';

const VAULT = 'TWq9eJbomJDmkME7ahC4renGL2BXacL2vd';
const RECIPIENT = 'TGjtodRV2nm6tQd9hsxiecLNN9QmhhVbbD';
const COLLECTOR = 'TFhcYVArFkJW6bPUDid4AFCAjKmh6Ez3vv';
const SPOOFER = 'TNpFc6D1wF1NEZVdX1nPTm1yPPX3tUm1sV';
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const TRX = 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb';
const T0 = 1_790_000_000_000;

const usdtInfo = { address: USDT, symbol: 'USDT', decimals: 6 };

/** `n` sponsored USDT sends (newest first), TRX fee: 2 vault events each. */
function sends(n: number) {
  const events = [];
  const trc20 = [];
  const internal = [];
  for (let i = 0; i < n; i++) {
    const txid = `send${i}`;
    const ts = T0 - i * 60_000;
    events.push({
      transaction_id: txid,
      block_number: 1000 - i,
      block_timestamp: ts,
      event_name: 'FeePaid',
      result: { token: TRX, recipient: COLLECTOR, amount: '6300000' },
    });
    events.push({
      transaction_id: txid,
      block_number: 1000 - i,
      block_timestamp: ts,
      event_name: 'Executed',
      result: {},
    });
    trc20.push({
      transaction_id: txid,
      token_info: usdtInfo,
      block_timestamp: ts,
      from: VAULT,
      to: RECIPIENT,
      value: String(1_000_000 * (i + 1)),
    });
    internal.push({
      tx_id: txid,
      block_timestamp: ts,
      from_address: VAULT,
      to_address: COLLECTOR,
      data: { call_value: { _: 6300000 } },
    });
  }
  return { events, trc20, internal };
}

/** Serve the fake TronGrid: honours `limit` and the `fingerprint` cursor. */
function serve(data: {
  events?: unknown[];
  trc20?: unknown[];
  internal?: unknown[];
  transfers?: unknown[];
}) {
  m.calls = [];
  m.get.mockImplementation(async (url: string, config) => {
    m.calls.push({ url, config });
    const list = url.endsWith('/events')
      ? (data.events ?? [])
      : url.endsWith('/transactions/trc20')
        ? (data.trc20 ?? [])
        : url.endsWith('/internal-transactions')
          ? (data.internal ?? [])
          : (data.transfers ?? []);
    const start = Number(config.params.fingerprint ?? 0);
    const end = start + config.params.limit;
    return {
      data: {
        data: list.slice(start, end),
        success: true,
        meta: end < list.length ? { fingerprint: String(end) } : {},
      },
    };
  });
}

beforeEach(() => {
  m.get.mockReset();
});

describe('TRON history: vault events are paged deeper than the transfers', () => {
  it('Home (10 rows): all 10 genuine sends are shown, not only the 5 the first 10 events cover', async () => {
    serve(sends(10));
    const rows = await fetchTronTransactions(VAULT, 'tron', 0, 10);
    expect(rows).toHaveLength(10);
    expect(rows.map((r) => r.txid)).toEqual(
      Array.from({ length: 10 }, (_, i) => `send${i}`),
    );
    // every one is an outgoing USDT row carrying its TRX fee
    for (const row of rows) {
      expect(BigInt(row.amount) < 0n).toBe(true);
      expect(row.tokenSymbol).toBe('USDT');
      expect(row.fee).toBe('6300000');
    }
  });

  it('pages the events past one TronGrid page when the transfers reach further back', async () => {
    // 150 sends = 300 vault events: more than one events page of 200.
    serve(sends(150));
    const rows = await fetchTronTransactions(VAULT, 'tron', 0, 150);
    expect(rows).toHaveLength(150);
    const eventCalls = m.calls.filter((c) => c.url.endsWith('/events'));
    expect(eventCalls.length).toBeGreaterThan(1);
    expect(eventCalls[1].config.params.fingerprint).toBe('200');
  });

  it('stops paging events once they reach back past the oldest outgoing row', async () => {
    // 5 recent sends, then 600 older vault events with no transfer row here.
    const s = sends(5);
    const older = Array.from({ length: 600 }, (_, i) => ({
      transaction_id: `old${i}`,
      block_timestamp: T0 - 10_000_000 - i,
      event_name: 'Executed',
      result: {},
    }));
    serve({ ...s, events: [...s.events, ...older] });
    const rows = await fetchTronTransactions(VAULT, 'tron', 0, 10);
    expect(rows).toHaveLength(5);
    expect(m.calls.filter((c) => c.url.endsWith('/events'))).toHaveLength(1);
  });

  it('a spoofed "from = vault" transfer with no Executed event anywhere stays hidden', async () => {
    const s = sends(3);
    s.trc20.push({
      transaction_id: 'spoof',
      token_info: usdtInfo,
      block_timestamp: T0 - 5 * 60_000,
      from: VAULT,
      to: SPOOFER,
      value: '5000000',
    });
    serve(s);
    const rows = await fetchTronTransactions(VAULT, 'tron', 0, 10);
    expect(rows.map((r) => r.txid)).toEqual(['send0', 'send1', 'send2']);
    expect(rows.some((r) => r.receiver === SPOOFER)).toBe(false);
  });

  it('the paged feed serves later pages too', async () => {
    serve(sends(30));
    const page2 = await fetchTronTransactions(VAULT, 'tron', 10, 20);
    expect(page2.map((r) => r.txid)).toEqual(
      Array.from({ length: 10 }, (_, i) => `send${i + 10}`),
    );
  });

  it('every history request carries a timeout', async () => {
    serve(sends(2));
    await fetchTronTransactions(VAULT, 'tron', 0, 10);
    expect(m.calls.length).toBeGreaterThanOrEqual(4);
    for (const call of m.calls) {
      expect(call.config.timeout).toBe(TRON_HTTP_TIMEOUT_MS);
    }
  });
});

describe('TRON full history (CSV export)', () => {
  /** 60 genuine sends interleaved with 60 dust rows that are dropped. */
  function mixed() {
    const s = sends(60);
    const dust = Array.from({ length: 60 }, (_, i) => ({
      transaction_id: `dust${i}`,
      token_info: usdtInfo,
      block_timestamp: T0 - i * 60_000 + 1,
      from: SPOOFER,
      to: VAULT,
      value: '1',
    }));
    const trc20 = [];
    for (let i = 0; i < 60; i++) trc20.push(dust[i], s.trc20[i]);
    return { ...s, trc20 };
  }

  it('fetchAllAddressTransactions returns every send although dropped rows shorten each page', async () => {
    serve(mixed());
    const rows = await fetchAllAddressTransactions(VAULT, 'tron');
    expect(rows).toHaveLength(60);
    expect(new Set(rows.map((r) => r.txid)).size).toBe(60);
  });

  it('the CSV export lists every send', async () => {
    serve(mixed());
    const csv = await fetchDataForCSV(VAULT, 'tron');
    expect(csv).toHaveLength(60);
    expect(csv.every((row) => row.Currency === 'USDT')).toBe(true);
    expect(csv.every((row) => row['Fee Currency'] === 'TRX')).toBe(true);
  });
});
