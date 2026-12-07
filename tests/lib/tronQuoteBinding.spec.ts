// @ts-nocheck test suite
/**
 * Relay quote hardening (lib/tron.ts):
 *  - `feeOptions` only LABELS the fee choice; the fee that is signed is
 *    `fee`. A quote whose option for the quoted fee token states another
 *    amount (or offers a token twice) is refused, and the choices shown
 *    always lead with the quoted fee itself;
 *  - the quote request carries a timeout.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const m = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('axios', () => ({ default: { post: m.post, get: vi.fn() } }));
vi.mock('@storage/ssp', () => ({
  sspConfig: () => ({ maxTxFeeUSD: 100, relay: 'relay' }),
}));

import {
  TRON_HTTP_TIMEOUT_MS,
  TRON_TRX_FEE_TOKEN,
  parseTronQuote,
  requestTronQuote,
  tronFeeChoices,
} from '../../src/lib/tron';

const TRX = TRON_TRX_FEE_TOKEN;
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const USDD = 'TXDk8mbtRbXeYuMNS83CfKPaYYT8XWv9Hz';
const COLLECTOR = 'TFhcYVArFkJW6bPUDid4AFCAjKmh6Ez3vv';
const VAULT = 'TWq9eJbomJDmkME7ahC4renGL2BXacL2vd';

const raw = (over = {}) => ({
  vault: VAULT,
  deployed: true,
  nonce: '7',
  deadline: '1790000000',
  fee: { token: TRX, amount: '6300000', recipient: COLLECTOR },
  feeOptions: [
    { token: TRX, amount: '6300000' },
    { token: USDT, amount: '3500000' },
  ],
  energy: { estimate: '102000' },
  sponsorAvailable: true,
  ...over,
});

beforeEach(() => {
  m.post.mockReset();
});

describe('TRON quote: feeOptions are bound to the signed fee', () => {
  it('accepts a quote whose option for the fee token states the quoted amount', () => {
    expect(parseTronQuote(raw()).fee.amount).toBe('6300000');
    // no option for the fee token at all is fine: the fee itself is shown
    expect(
      parseTronQuote(raw({ feeOptions: [{ token: USDT, amount: '3500000' }] }))
        .feeOptions,
    ).toHaveLength(1);
  });

  it('refuses a quote that labels the fee token with another amount', () => {
    expect(() =>
      parseTronQuote(
        raw({
          fee: { token: TRX, amount: '30000000', recipient: COLLECTOR },
          feeOptions: [
            { token: TRX, amount: '1000000' },
            { token: USDT, amount: '3500000' },
          ],
        }),
      ),
    ).toThrow(/fee options disagree/);
  });

  it('refuses a quote that offers the same fee token twice', () => {
    expect(() =>
      parseTronQuote(
        raw({
          feeOptions: [
            { token: TRX, amount: '6300000' },
            { token: USDT, amount: '3500000' },
            { token: USDT, amount: '1' },
          ],
        }),
      ),
    ).toThrow(/twice/);
  });

  it('tronFeeChoices leads with the quoted fee and keeps only allowed tokens', () => {
    const choices = tronFeeChoices(
      {
        fee: { token: TRX, amount: '30000000', recipient: COLLECTOR },
        feeOptions: [
          { token: TRX, amount: '1000000' },
          { token: USDT, amount: '3500000' },
          { token: USDD, amount: '9' },
        ],
      },
      [TRX, USDT],
    );
    expect(choices).toEqual([
      { token: TRX, amount: '30000000' },
      { token: USDT, amount: '3500000' },
    ]);
  });
});

describe('TRON quote request', () => {
  it('carries a timeout so a stalled relay cannot hang the fee', async () => {
    m.post.mockResolvedValue({ data: { status: 'success', data: raw() } });
    await requestTronQuote({
      chain: 'tron',
      signers: [VAULT],
      threshold: 1,
      calls: [],
    });
    expect(m.post).toHaveBeenCalledTimes(1);
    const [url, , config] = m.post.mock.calls[0];
    expect(url).toBe('https://relay/v1/tron/quote');
    expect(config).toEqual({ timeout: TRON_HTTP_TIMEOUT_MS });
    expect(TRON_HTTP_TIMEOUT_MS).toBeGreaterThan(0);
    expect(TRON_HTTP_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
  });

  it('surfaces the timeout as an error instead of waiting', async () => {
    m.post.mockRejectedValue(
      Object.assign(new Error('timeout of 30000ms exceeded'), {
        code: 'ECONNABORTED',
      }),
    );
    await expect(
      requestTronQuote({ chain: 'tron', signers: [], threshold: 1, calls: [] }),
    ).rejects.toThrow(/timeout/);
  });
});
