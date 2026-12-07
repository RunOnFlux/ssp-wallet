// @vitest-environment jsdom
// @ts-nocheck test suite
/**
 * enterprise_vault_address for a TRON vault (TRON_FIX_SPEC §1), rendered for
 * real with the REAL descriptor gate: the address is derived on this device
 * from the verified descriptor, compared case-sensitively, and refused while
 * the SDK pins no deployment.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import enHome from '../../src/translations/resources/en/home.json';
import enCommon from '../../src/translations/resources/en/common.json';
import vectors from '../fixtures/tron-ssp-vectors.json';

const m = vi.hoisted(() => ({ live: true, wk: '' }));

// Test-environment plumbing only (see enterpriseVaultSignTxTron.spec.ts).
vi.mock('buffer', async () => await vi.importActual('node:buffer'));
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
vi.mock('../../src/hooks', () => ({
  useAppSelector: (sel) =>
    sel({
      passwordBlob: { passwordBlob: 'pwblob' },
      sspState: { sspWalletKeyInternalIdentity: m.wk },
    }),
}));
vi.mock('react-i18next', () => {
  const lookup = (key: string) => {
    const [ns, path] = key.includes(':') ? key.split(':') : ['home', key];
    const root = ns === 'common' ? enCommon : enHome;
    const v = path.split('.').reduce((o, k) => (o ? o[k] : undefined), root);
    return typeof v === 'string' ? v : key;
  };
  return { useTranslation: () => ({ t: lookup }) };
});
vi.mock('@metamask/browser-passworder', () => ({
  decrypt: async (_pw, blob) =>
    blob === 'pwblob'
      ? 'password'
      : 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
}));
vi.mock('react-secure-storage', () => ({
  default: { getItem: () => 'seedblob' },
}));
vi.mock('../../src/lib/fingerprint', () => ({ getFingerprint: () => 'fp' }));
vi.mock('../../src/components/SspConnect/RequesterOrigin', () => ({
  default: () => null,
}));

import VaultAddressDisplay from '../../src/components/VaultAddressDisplay/VaultAddressDisplay';
import {
  MEMBER_A,
  MEMBER_B,
  tronDescriptor,
  wkIdentityOf,
} from '../helpers/tronVaultDescriptor';

const DUAL = vectors.enterpriseDual2of2;
const VAULT = tronDescriptor({
  members: [MEMBER_A, MEMBER_B],
  requiredSigners: 2,
});

let root;
let openAction;

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function render(expectedAddress: string) {
  openAction = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(VaultAddressDisplay, {
        open: true,
        openAction,
        requesterInfo: null,
        vaultDescriptor: VAULT.descriptor,
        vaultDescriptorHash: VAULT.hash,
        addressIndex: 0,
        expectedAddress,
        vaultName: 'Treasury',
        orgName: 'Org',
      }),
    );
  });
  await flush();
}

const button = (label: string) =>
  [...document.body.querySelectorAll('button')].find(
    (b) => b.textContent === label,
  );

const realWarn = console.warn;
const realError = console.error;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const quiet =
    (real) =>
    (...args) => {
      if (typeof args[0] === 'string' && args[0].startsWith('Warning: [antd'))
        return;
      real(...args);
    };
  console.warn = quiet(realWarn);
  console.error = quiet(realError);
  window.matchMedia ??= () => ({
    matches: false,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  m.live = true;
  m.wk = wkIdentityOf(MEMBER_A);
  localStorage.clear();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  console.warn = realWarn;
  console.error = realError;
});

describe('VaultAddressDisplay — TRON', () => {
  it('derives the vector address on this device and reports MATCH', async () => {
    await render(DUAL.address);
    await act(async () => button(enHome.vaultDescriptor.pin_approve).click());
    await flush();
    const text = document.body.textContent;
    expect(text).toContain(DUAL.address);
    expect(text).toContain(enHome.vaultDescriptor.match);
    expect(text).not.toContain(enHome.vaultDescriptor.mismatch_detail);
  });

  it('reports MISMATCH for the same address in another case (base58)', async () => {
    await render(DUAL.address.toLowerCase());
    await act(async () => button(enHome.vaultDescriptor.pin_approve).click());
    await flush();
    const text = document.body.textContent;
    expect(text).toContain(DUAL.address);
    expect(text).toContain(enHome.vaultDescriptor.mismatch_detail);
  });

  it('reports MISMATCH for another vault address', async () => {
    await render(vectors.enterpriseSingle2of3.address);
    await act(async () => button(enHome.vaultDescriptor.pin_approve).click());
    await flush();
    expect(document.body.textContent).toContain(
      enHome.vaultDescriptor.mismatch_detail,
    );
  });

  it('shows no address at all while TRON is not live', async () => {
    m.live = false;
    await render(DUAL.address);
    expect(button(enHome.vaultDescriptor.pin_approve)).toBeUndefined();
    const text = document.body.textContent;
    expect(text).toContain('TRON vaults are not live yet');
    expect(text).not.toContain(enHome.vaultDescriptor.match_detail);
    expect(text).not.toContain(enHome.vaultDescriptor.address_derived);
  });
});
