// @vitest-environment jsdom
// @ts-nocheck test suite
/**
 * EnterpriseVaultSignTx — the TRON branch, rendered for real (antd + React),
 * with the REAL wallet derivation, the REAL SDK and the REAL vault-descriptor
 * gate (only I/O is mocked). A dual 2-of-2 vault at org 100 from the
 * cross-repo vectors: this wallet is mnemonic W (member A = W + Kk, member B =
 * S3 + Z). Every request carries a genuine, attested vault descriptor; the
 * first request of a vault goes through the real pin-confirm screen.
 *
 * Vault descriptor rules under test (TRON_FIX_SPEC §1):
 *  - the Op's signers, threshold and vault must be the ones this device
 *    derives from the verified descriptor — a signer set that is
 *    CREATE2-self-consistent but is not the descriptor's is refused, as is a
 *    wrong threshold or a wrong signing mode;
 *  - while the SDK pins no deployment, every TRON vault request is refused;
 *  - a wallet that is not a member of the descriptor signs nothing.
 *
 * Contract §3/§5 rules under test:
 *  - the Op in `tronOp` must derive to its vault, hash to rawUnsignedTx and
 *    match the proposal recipients — otherwise Sign is disabled and nothing is
 *    signed or posted;
 *  - this wallet's leaf m/48'/195'/100'/0'/0/0 must be a signer;
 *  - the wallet signs the digest (65 bytes) and returns it in
 *    walletSignatures; walletSignedHex is never set; tronOp is threaded to Key;
 *  - key_only forwards without a wallet signature;
 *  - the Key's reply signature must recover to another vault signer.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import enHome from '../../src/translations/resources/en/home.json';
import enCommon from '../../src/translations/resources/en/common.json';
import vectors from '../fixtures/tron-ssp-vectors.json';

const m = vi.hoisted(() => ({
  post: vi.fn(),
  // false = the SDK's real, unpinned network (TRON not live)
  live: true,
  // this wallet's WK identity (set once the descriptor helper is loaded)
  wk: '',
  socket: {
    enterpriseVaultSigned: null,
    clearEnterpriseVaultSigned: () => {},
    enterpriseVaultSignRejected: null,
    clearEnterpriseVaultSignRejected: () => {},
  },
}));

// Test-environment plumbing only: under jsdom, `import 'buffer'` resolves to
// the npm polyfill while utxo-lib (the WK identity check of the real gate)
// runs on Node's Buffer; in the extension both are the same polyfill.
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
vi.mock('../../src/hooks', () => {
  const state = () => ({
    passwordBlob: { passwordBlob: 'pwblob' },
    sspState: { sspWalletKeyInternalIdentity: m.wk },
    fiatCryptoRates: { cryptoRates: { tron: 0.3 }, fiatRates: { USD: 1 } },
  });
  return { useAppSelector: (sel) => sel(state()) };
});
vi.mock('../../src/hooks/useRelayAuth', () => ({
  // I/O only: the relay auth header (signed with the identity key) is not
  // what these tests are about; the wallet must hold one to post at all.
  useRelayAuth: () => ({
    isAuthAvailable: true,
    createWkIdentityAuth: async () => ({
      signature: 'sig',
      message: 'msg',
      publicKey: 'pk',
    }),
  }),
}));
vi.mock('../../src/hooks/useSocket', () => ({
  useSocket: () => ({ ...m.socket }),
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
vi.mock('../../src/components/HandshakeAnimation/HandshakeAnimation', () => ({
  default: () => null,
}));
vi.mock('../../src/components/EnterpriseVaultSignTx/VaultRiskStrip', () => ({
  default: () => null,
}));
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
vi.mock('../../src/lib/wkSign', () => ({ generateRequestId: () => 'req-1' }));
vi.mock('axios', () => ({ default: { post: m.post } }));
vi.mock('@storage/ssp', () => ({
  sspConfig: () => ({ maxTxFeeUSD: 100, relay: 'relay' }),
}));

import * as T from '@runonflux/tron-multisig';
import EnterpriseVaultSignTx from '../../src/components/EnterpriseVaultSignTx/EnterpriseVaultSignTx';
import { getMasterXpriv, generateAddressKeypair } from '../../src/lib/wallet';
import { tronLeafAddress, tronNetwork } from '../../src/lib/tron';
import { deriveVaultAddressFromDescriptor } from '../../src/lib/vaultDescriptorDerive';
import { listVaultPins } from '../../src/lib/vaultPins';
import {
  Kk,
  MEMBER_A,
  MEMBER_B,
  MEMBER_C,
  S3,
  W,
  tronDescriptor,
  wkIdentityOf,
} from '../helpers/tronVaultDescriptor';

const chain = 'tron';
const ORG = 100;
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const RECIPIENT = 'TGjtodRV2nm6tQd9hsxiecLNN9QmhhVbbD';
const COLLECTOR = 'TFhcYVArFkJW6bPUDid4AFCAjKmh6Ez3vv';
const leafKey = (mnemonic) =>
  generateAddressKeypair(
    getMasterXpriv(mnemonic, 48, 195, ORG, 'p2sh', chain),
    0,
    0,
    chain,
  );

const DUAL = vectors.enterpriseDual2of2;
const network = tronNetwork(chain);
const WK_A = wkIdentityOf(MEMBER_A);
// The vault of the vectors: members A and B, dual, 2 of 2.
const DUAL_VAULT = tronDescriptor({
  members: [MEMBER_A, MEMBER_B],
  requiredSigners: 2,
});
const KEY_ONLY_VAULT = tronDescriptor({
  members: [MEMBER_A, MEMBER_B],
  requiredSigners: 2,
  signingMode: 'key_only',
});
const nowS = BigInt(Math.floor(Date.now() / 1000));

function proposal(
  over: {
    signers?: string[];
    threshold?: number;
    calls?: unknown[];
  } = {},
) {
  const signers = over.signers ?? DUAL.signers;
  const threshold = over.threshold ?? DUAL.threshold;
  const config = T.buildConfig(signers, threshold);
  const vault = T.deriveVault(network, config).address;
  const op = T.buildOp({
    calls: over.calls ?? [T.trc20TransferCall(USDT, RECIPIENT, 25_000_000n)],
    nonce: 11n,
    deadline: nowS + 7n * 86400n,
    fee: T.trxFee(6_300_000n, COLLECTOR),
  });
  const digest = T.opDigest(network.chainId, vault, op);
  return {
    vault,
    op,
    digest,
    tronOp: JSON.stringify({
      network: 'mainnet',
      vault,
      signers: [...config.signers],
      threshold,
      op: T.opToJson(op),
    }),
    rawUnsignedTx: T.to0x(digest),
  };
}

let root;
let container;
let openAction;

async function flush(ms = 0) {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  }
}

let lastProps;
async function render(extra = {}) {
  openAction = vi.fn();
  const p = proposal();
  lastProps = {
    open: true,
    chain,
    orgIndex: ORG,
    vaultIndex: 0,
    recipients: JSON.stringify([{ address: RECIPIENT, amount: '25000000' }]),
    fee: '6300000',
    memo: '',
    rawUnsignedTx: p.rawUnsignedTx,
    inputDetails: JSON.stringify([{ addressIndex: 0 }]),
    vaultName: 'Treasury',
    orgName: 'Org',
    sourceAddress: p.vault,
    tronOp: p.tronOp,
    signingMode: 'dual',
    vaultDescriptor: DUAL_VAULT.descriptor,
    vaultDescriptorHash: DUAL_VAULT.hash,
    openAction,
    ...extra,
  };
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root.render(createElement(EnterpriseVaultSignTx, lastProps));
  });
  await flush();
}

async function rerender() {
  await act(async () => {
    root.render(createElement(EnterpriseVaultSignTx, { ...lastProps }));
  });
  await flush();
}

const pinButton = () =>
  [...document.body.querySelectorAll('button')].find(
    (b) => b.textContent === enHome.vaultDescriptor.pin_approve,
  );
/** First sight of a vault: confirm it on the real pin screen. */
async function confirmVault() {
  const pin = pinButton();
  expect(pin).toBeTruthy();
  await act(async () => pin.click());
  await flush();
}
/** render + confirm the (genuine) vault on the pin screen. */
async function renderConfirmed(extra = {}) {
  await render(extra);
  await confirmVault();
}
const signButton = () =>
  [...document.body.querySelectorAll('button')].find(
    (b) => b.textContent === enHome.enterpriseVaultSignTx.sign,
  );
const postedPayload = () => JSON.parse(m.post.mock.calls[0][1].payload);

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
  m.post.mockReset();
  m.post.mockResolvedValue({ data: {} });
  m.socket.enterpriseVaultSigned = null;
  m.live = true;
  m.wk = WK_A;
  localStorage.clear();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container = undefined;
  document.body.innerHTML = '';
  console.warn = realWarn;
  console.error = realError;
});

describe('EnterpriseVaultSignTx — TRON', () => {
  it("the vector vault contains this wallet leaf (m/48'/195'/100'/0'/0/0)", () => {
    const own = T.addressFromPublicKey(T.hexToBytes(leafKey(W).pubKey));
    expect(DUAL.signers).toContain(own);
    expect(proposal().vault).toBe(DUAL.address);
    // the same leaf from W's org-100 account xpub (what the backend derives)
    expect(
      tronLeafAddress(vectors.enterpriseSingle2of3.signerXpubs[0], 0, 0, chain),
    ).toBe(own);
  });

  it('dual: signs the digest, returns walletSignatures, never walletSignedHex', async () => {
    await renderConfirmed();
    const text = document.body.textContent;
    expect(text).toContain(RECIPIENT);
    expect(text).toContain('25 USDT');
    expect(text).toContain('6.3 TRX');
    expect(signButton().disabled).toBe(false);
    await act(async () => signButton().click());
    await flush();
    expect(m.post).toHaveBeenCalledTimes(1);
    const payload = postedPayload();
    expect(payload.walletSignedHex).toBeUndefined();
    expect(payload.tronOp).toBe(lastProps.tronOp);
    expect(payload.rawUnsignedTx).toBe(lastProps.rawUnsignedTx);
    expect(payload.walletSignatures).toHaveLength(1);
    const sig = payload.walletSignatures[0];
    expect(sig).toMatch(/^0x[0-9a-f]{130}$/);
    const own = T.addressFromPublicKey(T.hexToBytes(leafKey(W).pubKey));
    expect(
      T.recoverSigner(T.hexToBytes(lastProps.rawUnsignedTx), T.hexToBytes(sig)),
    ).toBe(own);
    expect(openAction).not.toHaveBeenCalled();

    // Key replies with its own 65-byte signature over the same digest.
    const keySig = T.to0x(
      T.localSigner(T.hexToBytes(leafKey(Kk).privKey)).signDigest(
        T.hexToBytes(lastProps.rawUnsignedTx),
      ),
    );
    m.socket.enterpriseVaultSigned = {
      keySignature: keySig,
      keyPubKey: leafKey(Kk).pubKey,
      requestId: 'req-1',
    };
    await rerender();
    expect(openAction).toHaveBeenCalledTimes(1);
    const [arg] = openAction.mock.calls[0];
    expect(arg.status).toBe('SUCCESS');
    expect(arg.result.walletSignatures).toEqual([sig]);
    expect(arg.result.keySignatures).toEqual([keySig]);
    expect(arg.result.signedHex).toBeUndefined();
  });

  it('the first request shows the real pin screen and pins only on sign', async () => {
    await render();
    const text = document.body.textContent;
    expect(text).toContain(enHome.vaultDescriptor.pin_intro);
    // the contract rule of a TRON vault: 2 × M of 2 × N keys in dual mode
    expect(text).toContain(enHome.vaultDescriptor.pin_tron_contract);
    // nothing is signable before the vault is confirmed
    expect(signButton().disabled).toBe(true);
    expect(listVaultPins()).toHaveLength(0);
    await confirmVault();
    expect(signButton().disabled).toBe(false);
    expect(listVaultPins()).toHaveLength(0);
    await act(async () => signButton().click());
    await flush();
    expect(m.post).toHaveBeenCalledTimes(1);
    expect(listVaultPins()).toHaveLength(1);
    expect(listVaultPins()[0].hash).toBe(DUAL_VAULT.hash);
    // the descriptor travels to SSP Key verbatim
    const payload = postedPayload();
    expect(payload.vaultDescriptor).toEqual(DUAL_VAULT.descriptor);
    expect(payload.vaultDescriptorHash).toBe(DUAL_VAULT.hash);
  });

  it('refuses a request without a vault descriptor', async () => {
    await render({
      vaultDescriptor: undefined,
      vaultDescriptorHash: undefined,
    });
    expect(pinButton()).toBeUndefined();
    expect(document.body.textContent).toContain(
      enHome.vaultDescriptor.err_missing,
    );
    const sign = signButton();
    expect(sign.disabled).toBe(true);
    await act(async () => sign.click());
    await flush();
    expect(m.post).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a forged signer set that is CREATE2-self-consistent and contains our leaf',
      () => {
        const own = T.addressFromPublicKey(T.hexToBytes(leafKey(W).pubKey));
        const attacker = T.addressFromPublicKey(
          T.localSigner(new Uint8Array(32).fill(7)).publicKey,
        );
        // On its own this envelope is flawless: the vault IS the CREATE2
        // address of its signers, our leaf is a signer, the digest matches.
        const p = proposal({ signers: [own, attacker], threshold: 1 });
        return {
          tronOp: p.tronOp,
          rawUnsignedTx: p.rawUnsignedTx,
          sourceAddress: p.vault,
        };
      },
    ],
    [
      "the vault's signers under a weaker threshold",
      () => {
        const p = proposal({ threshold: 2 });
        return {
          tronOp: p.tronOp,
          rawUnsignedTx: p.rawUnsignedTx,
          sourceAddress: p.vault,
        };
      },
    ],
    [
      'a source address that is not the derived vault',
      () => ({
        sourceAddress: undefined,
        inputDetails: '[{"addressIndex":1}]',
      }),
    ],
  ])('the descriptor gate blocks %s', async (_why, make) => {
    await renderConfirmed(make());
    const text = document.body.textContent;
    expect(text).toContain(enHome.vaultDescriptor.err_derivation);
    const sign = signButton();
    expect(sign.disabled).toBe(true);
    await act(async () => sign.click());
    await flush();
    expect(m.post).not.toHaveBeenCalled();
    expect(listVaultPins()).toHaveLength(0);
  });

  it("blocks a request whose signing mode is not the vault's", async () => {
    // dual vault, request claims key_only (the wallet would forward unsigned)
    await render({ signingMode: 'key_only' });
    expect(pinButton()).toBeUndefined();
    expect(document.body.textContent).toContain(
      enHome.vaultDescriptor.err_derivation,
    );
    const sign = signButton();
    expect(sign.disabled).toBe(true);
    await act(async () => sign.click());
    await flush();
    expect(m.post).not.toHaveBeenCalled();
  });

  it('blocks a descriptor of another mode for the same members', async () => {
    // The Op is the dual vault's; the (genuine) descriptor is key_only.
    await renderConfirmed({
      signingMode: 'key_only',
      vaultDescriptor: KEY_ONLY_VAULT.descriptor,
      vaultDescriptorHash: KEY_ONLY_VAULT.hash,
    });
    expect(document.body.textContent).toContain(
      enHome.vaultDescriptor.err_derivation,
    );
    const sign = signButton();
    expect(sign.disabled).toBe(true);
    await act(async () => sign.click());
    await flush();
    expect(m.post).not.toHaveBeenCalled();
  });

  it('refuses every TRON vault request while TRON is not live (SDK pins null)', async () => {
    m.live = false;
    await render();
    // no pin screen: there is no vault address to confirm
    expect(pinButton()).toBeUndefined();
    expect(document.body.textContent).toContain('TRON vaults are not live yet');
    const sign = signButton();
    expect(sign.disabled).toBe(true);
    await act(async () => sign.click());
    await flush();
    expect(m.post).not.toHaveBeenCalled();
    expect(listVaultPins()).toHaveLength(0);
  });

  it('a forged Key reply cannot replace the wallet signature or mislabel the key', async () => {
    await renderConfirmed();
    await act(async () => signButton().click());
    await flush();
    const own = postedPayload().walletSignatures[0];
    const keySig = T.to0x(
      T.localSigner(T.hexToBytes(leafKey(Kk).privKey)).signDigest(
        T.hexToBytes(lastProps.rawUnsignedTx),
      ),
    );
    // relay-delivered reply: extra EVM/UTXO fields must be ignored for TRON
    m.socket.enterpriseVaultSigned = {
      keySignature: keySig,
      keyPubKey: leafKey(Kk).pubKey,
      signerContribution: '0x' + '66'.repeat(65),
      signedHex: 'deadbeef',
      requestId: 'req-1',
    };
    await rerender();
    const [arg] = openAction.mock.calls[0];
    expect(arg.status).toBe('SUCCESS');
    expect(arg.result.walletSignatures).toEqual([own]);
    expect(arg.result.keySignatures).toEqual([keySig]);
    expect(arg.result.signedHex).toBeUndefined();
  });

  it('refuses a Key reply whose keyPubKey is not the key that signed', async () => {
    await renderConfirmed();
    await act(async () => signButton().click());
    await flush();
    const keySig = T.to0x(
      T.localSigner(T.hexToBytes(leafKey(Kk).privKey)).signDigest(
        T.hexToBytes(lastProps.rawUnsignedTx),
      ),
    );
    m.socket.enterpriseVaultSigned = {
      keySignature: keySig,
      keyPubKey: leafKey(S3).pubKey,
      requestId: 'req-1',
    };
    await rerender();
    expect(openAction).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ERROR',
        data: enHome.enterpriseVaultSignTx.tron_key_signature_invalid,
      }),
    );
  });

  it('refuses a Key reply signed by a non-member', async () => {
    await renderConfirmed();
    await act(async () => signButton().click());
    await flush();
    const stranger = T.to0x(
      T.localSigner(new Uint8Array(32).fill(7)).signDigest(
        T.hexToBytes(lastProps.rawUnsignedTx),
      ),
    );
    m.socket.enterpriseVaultSigned = {
      keySignature: stranger,
      keyPubKey: 'x',
      requestId: 'req-1',
    };
    await rerender();
    expect(openAction).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ERROR',
        data: enHome.enterpriseVaultSignTx.tron_key_signature_invalid,
      }),
    );
  });

  it.each([
    [
      'rawUnsignedTx is not the digest of the Op',
      () => ({ rawUnsignedTx: T.to0x(new Uint8Array(32).fill(1)) }),
    ],
    [
      'the vault does not derive from signers/threshold',
      () => {
        const p = proposal();
        const env = JSON.parse(p.tronOp);
        env.vault = vectors.enterpriseSingle2of3.address;
        return { tronOp: JSON.stringify(env) };
      },
    ],
    [
      'the proposal recipients differ from the Op',
      () => ({
        recipients: JSON.stringify([
          { address: RECIPIENT, amount: '26000000' },
        ]),
      }),
    ],
    [
      'the Op approves a spender (enterprise policy off)',
      () => {
        const p = proposal({
          calls: [T.approveCall(USDT, RECIPIENT, 10n)],
        });
        return {
          tronOp: p.tronOp,
          rawUnsignedTx: p.rawUnsignedTx,
          recipients: '[]',
        };
      },
    ],
  ])('blocks signing when %s', async (_why, make) => {
    await renderConfirmed(make());
    expect(document.body.textContent).toContain(
      enHome.enterpriseVaultSignTx.tron_verify_failed,
    );
    const sign = signButton();
    expect(sign.disabled).toBe(true);
    await act(async () => sign.click());
    await flush();
    expect(m.post).not.toHaveBeenCalled();
  });

  it('never signs a TRON Op presented as a message signature', async () => {
    // A request carrying both a TRON Op and a sign-in "message" would render
    // only the message while the Op digest is what gets signed.
    await renderConfirmed({
      signMessage: 'Sign in to Example dApp — no funds move',
    });
    const text = document.body.textContent;
    // the message view never replaces the TRON verification …
    expect(text).not.toContain('Sign in to Example dApp');
    expect(text).toContain(enHome.enterpriseVaultSignTx.tron_verify_failed);
    // … which refuses the combination
    expect(text).toContain(
      enHome.enterpriseVaultSignTx.tron_message_unsupported,
    );
    const sign = signButton();
    expect(sign.disabled).toBe(true);
    await act(async () => sign.click());
    await flush();
    expect(m.post).not.toHaveBeenCalled();
  });

  it('blocks a proposal without tronOp', async () => {
    await renderConfirmed({ tronOp: undefined });
    expect(document.body.textContent).toContain(
      enHome.enterpriseVaultSignTx.tron_op_missing,
    );
    expect(signButton().disabled).toBe(true);
  });

  it('refuses to sign when this wallet is not a member of the vault', async () => {
    // The vault is genuine (members A and B); this wallet is member C's.
    m.wk = wkIdentityOf(MEMBER_C);
    await render();
    expect(pinButton()).toBeUndefined();
    expect(document.body.textContent).toContain(
      'this wallet is not a signer of the vault',
    );
    const sign = signButton();
    expect(sign.disabled).toBe(true);
    await act(async () => sign.click());
    await flush();
    expect(m.post).not.toHaveBeenCalled();
  });

  it("refuses a descriptor that attributes another device's xpub to this wallet", async () => {
    // Members B and C only, but relabelled with this wallet's WK identity
    // would need our attestation; a descriptor naming us with S3's xpub fails.
    const forged = tronDescriptor({
      members: [MEMBER_A, MEMBER_B],
      requiredSigners: 2,
      mutate: (d) => {
        const [a, b] = d.members;
        const mine = a.wkIdentity === WK_A ? a : b;
        const other = mine === a ? b : a;
        mine.xpubWallet = other.xpubWallet;
      },
    });
    await render({
      vaultDescriptor: forged.descriptor,
      vaultDescriptorHash: forged.hash,
    });
    expect(pinButton()).toBeUndefined();
    expect(signButton().disabled).toBe(true);
    expect(document.body.textContent).toContain(
      enHome.vaultDescriptor.err_invalid,
    );
  });

  it('key_only forwards the Op without a wallet signature', async () => {
    // A genuine key_only vault of the same members: one key leaf each.
    const derived = deriveVaultAddressFromDescriptor(
      KEY_ONLY_VAULT.descriptor,
      0,
      0,
    );
    const p = proposal({
      signers: derived.tronSigners,
      threshold: derived.tronThreshold,
    });
    expect(p.vault).toBe(derived.address);
    await renderConfirmed({
      signingMode: 'key_only',
      vaultDescriptor: KEY_ONLY_VAULT.descriptor,
      vaultDescriptorHash: KEY_ONLY_VAULT.hash,
      tronOp: p.tronOp,
      rawUnsignedTx: p.rawUnsignedTx,
      sourceAddress: p.vault,
    });
    expect(signButton().disabled).toBe(false);
    await act(async () => signButton().click());
    await flush();
    expect(m.post).toHaveBeenCalledTimes(1);
    const payload = postedPayload();
    expect(payload.signingMode).toBe('key_only');
    expect(payload.walletSignatures).toEqual([]);
    expect(payload.walletSignedHex).toBeUndefined();
    expect(payload.tronOp).toBe(lastProps.tronOp);
  });

  it('key_only, backend shape (unused wallet side present): same vault, forwards unsigned', async () => {
    // relay-enterprise stores both xpubs + attestations in every mode.
    const full = tronDescriptor({
      members: [MEMBER_A, MEMBER_B],
      requiredSigners: 2,
      signingMode: 'key_only',
      bothSides: true,
    });
    expect(full.hash).not.toBe(KEY_ONLY_VAULT.hash);
    const derived = deriveVaultAddressFromDescriptor(full.descriptor, 0, 0);
    expect(derived.address).toBe(
      deriveVaultAddressFromDescriptor(KEY_ONLY_VAULT.descriptor, 0, 0).address,
    );
    const p = proposal({
      signers: derived.tronSigners,
      threshold: derived.tronThreshold,
    });
    await renderConfirmed({
      signingMode: 'key_only',
      vaultDescriptor: full.descriptor,
      vaultDescriptorHash: full.hash,
      tronOp: p.tronOp,
      rawUnsignedTx: p.rawUnsignedTx,
      sourceAddress: p.vault,
    });
    expect(signButton().disabled).toBe(false);
    await act(async () => signButton().click());
    await flush();
    expect(m.post).toHaveBeenCalledTimes(1);
    const payload = postedPayload();
    expect(payload.walletSignatures).toEqual([]);
    expect(payload.vaultDescriptorHash).toBe(full.hash);
    expect(listVaultPins()[0].hash).toBe(full.hash);
  });

  it('shows a vault self-call (on-chain nonce invalidation) as an action', async () => {
    const p = proposal();
    const cancel = proposal({
      calls: [
        T.selfCall(p.vault, {
          action: 'invalidateNonces',
          word: 0n,
          mask: 1n << 11n,
        }),
      ],
    });
    await renderConfirmed({
      tronOp: cancel.tronOp,
      rawUnsignedTx: cancel.rawUnsignedTx,
      recipients: '[]',
    });
    expect(document.body.textContent).toContain(
      enHome.enterpriseVaultSignTx.tron_vault_action,
    );
    expect(document.body.textContent).toContain('invalidateNonces');
    expect(signButton().disabled).toBe(false);
    await act(async () => signButton().click());
    await flush();
    expect(m.post).toHaveBeenCalledTimes(1);
  });
});
