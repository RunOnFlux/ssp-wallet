// @vitest-environment jsdom
// @ts-nocheck test suite
/**
 * PaymentRequest (the `pay` dApp request) — availability guard. The dialog
 * switches chains with its own code, so it must apply the same guard as
 * switchToChain: a TRON network whose vaults are not live is never entered,
 * even when xpubs for it are in storage.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import vectors from '../fixtures/tron-ssp-vectors.json';

const m = vi.hoisted(() => ({
  live: true,
  navigate: vi.fn(),
  dispatch: vi.fn(),
  toast: vi.fn(),
  store: {},
}));

vi.mock('@runonflux/tron-multisig', async (importOriginal) => {
  const actual = await importOriginal();
  const vectorNet = actual.getNetwork({
    ...actual.NETWORKS.mainnet,
    name: 'ssp-vectors',
    factory: 'THEmkXNjoxz6zj7wDBtXRd1DCYeLTvRYSB',
    implementation: 'TJEfVHrNkFfPdyNVFmY8cvJPm77rDQfSn3',
    sponsor: 'TJEfVHrNkFfPdyNVFmY8cvJPm77rDQfSn3',
    feeCollector: 'TFhcYVArFkJW6bPUDid4AFCAjKmh6Ez3vv',
  });
  return {
    ...actual,
    getNetwork: (n) =>
      n === 'mainnet' && m.live ? vectorNet : actual.getNetwork(n),
  };
});
vi.mock('../../src/hooks', () => {
  const chainState = {
    // the worst case: TRON xpubs ARE in the store
    xpubWallet:
      'xpub6DugByuv8jZ582WqjRXeieyXbrsEdQvnuF6TfF2YGZW8LmrGQ6E1HGcRA7zrsX2uRLSpMEHwnpc5np6odeCJBhwcXi1MBDtwikT4MbfK8Uo',
    xpubKey:
      'xpub6EEnUgN1rd2paX4iybUKeC5qeiXxYv7jBCVawi1a3HnTfycaUGn2s2xWcBX7jcE7M18EJLw3HUJa9iG9vVRQTMa5bcZDpTzGyh8iBMARBS3',
  };
  const state = {
    sspState: { identityChain: 'btc' },
    btc: chainState,
    tron: chainState,
    passwordBlob: { passwordBlob: 'pwblob' },
  };
  return {
    useAppSelector: (sel) => sel(state),
    useAppDispatch: () => m.dispatch,
  };
});
vi.mock('../../src/store', () => {
  const names = [
    'setAddress',
    'setRedeemScript',
    'setWitnessScript',
    'setTransactions',
    'setNodes',
    'setBalance',
    'setUnconfirmedBalance',
    'setBlockheight',
    'setWalletInUse',
    'setChainInitialState',
    'setXpubWallet',
    'setXpubKey',
    'setTokenBalances',
    'setActivatedTokens',
    'setImportedTokens',
  ];
  const out = {};
  for (const name of names) {
    m.store[name] = vi.fn();
    out[name] = m.store[name];
  }
  out.setActiveChain = (chain) => ({ type: 'setActiveChain', chain });
  return out;
});
vi.mock('react-router', () => ({ useNavigate: () => m.navigate }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k) => k }),
}));
vi.mock('../../src/lib/toast', () => ({ toast: { open: m.toast } }));
vi.mock('localforage', () => ({
  default: { getItem: async () => null, setItem: async () => null },
}));
vi.mock('react-secure-storage', () => ({ default: { getItem: () => null } }));
vi.mock('../../src/lib/fingerprint', () => ({ getFingerprint: () => 'fp' }));
vi.mock('@metamask/browser-passworder', () => ({ decrypt: async () => '' }));

import PaymentRequest from '../../src/components/PaymentRequest/PaymentRequest';

const RECIPIENT = 'TGjtodRV2nm6tQd9hsxiecLNN9QmhhVbbD';
let root;
let openAction;

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function renderAndProceed(chain = 'tron') {
  openAction = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(PaymentRequest, {
        open: true,
        openAction,
        amount: '5',
        address: RECIPIENT,
        message: '',
        contract: '',
        chain,
      }),
    );
  });
  await flush();
  const proceed = [...document.body.querySelectorAll('button')].find(
    (b) => b.textContent === 'home:payment_request.proceed_to_pay',
  );
  await act(async () => proceed.click());
  await flush();
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  window.matchMedia ??= () => ({
    matches: false,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  m.live = true;
  m.navigate.mockReset();
  m.dispatch.mockReset();
  m.toast.mockReset();
  for (const fn of Object.values(m.store)) fn.mockReset();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('PaymentRequest — TRON availability guard', () => {
  it('refuses a TRON payment while TRON is not live, even with stored xpubs', async () => {
    m.live = false;
    await renderAndProceed();
    expect(openAction).toHaveBeenCalledTimes(1);
    expect(openAction).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'ERROR' }),
    );
    // the chain is never entered and the send screen never opened
    expect(m.dispatch).not.toHaveBeenCalled();
    expect(m.store.setAddress).not.toHaveBeenCalled();
    expect(m.store.setWalletInUse).not.toHaveBeenCalled();
    expect(m.navigate).not.toHaveBeenCalled();
  });

  it('proceeds to the TRON send screen once TRON is live', async () => {
    await renderAndProceed();
    expect(m.dispatch).toHaveBeenCalledWith({
      type: 'setActiveChain',
      chain: 'tron',
    });
    expect(m.store.setAddress).toHaveBeenCalledWith(
      'tron',
      '0-0',
      vectors.consumer.leaves['0-0'].address,
    );
    expect(m.navigate).toHaveBeenCalledWith(
      '/send',
      expect.objectContaining({
        state: expect.objectContaining({
          receiver: RECIPIENT,
          amount: '5',
          paymentAction: true,
        }),
      }),
    );
    expect(openAction).toHaveBeenCalledWith('continue');
  });
});
