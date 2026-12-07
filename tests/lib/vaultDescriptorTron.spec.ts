// @ts-nocheck test suite
/**
 * Vault descriptor — TRON family (TRON_FIX_SPEC §1), against the cross-repo
 * vectors (~/repos/tron-ssp-vectors.json). The descriptors are real: genuine
 * WK identities and xpub attestations, verified by the real gate.
 *
 * The SDK's NETWORKS pins are null (nothing is deployed), so the vectors' test
 * factory / implementation are injected through getNetwork — production code
 * only ever reads the SDK pins. `m.live = false` restores the real (unpinned)
 * network to exercise the fail-closed path.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import vectors from '../fixtures/tron-ssp-vectors.json';

const m = vi.hoisted(() => ({ live: true }));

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

import * as T from '@runonflux/tron-multisig';
import {
  VaultDescriptorError,
  isValidSigningMode,
  maxSignersFor,
  vaultChainFamily,
  verifyVaultDescriptor,
} from '../../src/lib/vaultDescriptor';
import {
  checkTronOpAgainstDescriptor,
  checkVaultSignRequest,
  deriveVaultAddressFromDescriptor,
  vaultAddressesEqual,
} from '../../src/lib/vaultDescriptorDerive';
import {
  MEMBER_A,
  MEMBER_B,
  MEMBER_C,
  W,
  tronAccountXpub,
  tronDescriptor,
  wkIdentityOf,
} from '../helpers/tronVaultDescriptor';

const DUAL = vectors.enterpriseDual2of2;
const SINGLE = vectors.enterpriseSingle2of3;
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const RECIPIENT = 'TGjtodRV2nm6tQd9hsxiecLNN9QmhhVbbD';

const dual = () =>
  tronDescriptor({ members: [MEMBER_A, MEMBER_B], requiredSigners: 2 });
const single = () =>
  tronDescriptor({
    members: [MEMBER_A, MEMBER_B, MEMBER_C],
    requiredSigners: 2,
    signingMode: 'wallet_only',
  });

const verify = (fixture = dual()) =>
  verifyVaultDescriptor(
    fixture.descriptor,
    fixture.hash,
    wkIdentityOf(MEMBER_A),
    'wallet',
    tronAccountXpub(W),
  );

/** A tronOp envelope + digest for any (signers, threshold). */
function request(signers: string[], threshold: number, over = {}) {
  const network = T.getNetwork('mainnet');
  const config = T.buildConfig(signers, threshold);
  const vault = T.deriveVault(network, config).address;
  const op = T.buildOp({
    calls: [T.trc20TransferCall(USDT, RECIPIENT, 25_000_000n)],
    nonce: 11n,
    deadline: BigInt(Math.floor(Date.now() / 1000)) + 86400n,
    fee: T.noFee(),
  });
  const envelope = {
    network: 'mainnet',
    vault,
    signers: [...config.signers],
    threshold,
    op: T.opToJson(op),
    ...over,
  };
  return {
    vault,
    tronOp: JSON.stringify(envelope),
    rawUnsignedTx: T.to0x(T.opDigest(network.chainId, vault, op)),
  };
}

const check = (d, r, extra = {}) =>
  checkVaultSignRequest(d, {
    isMessageSign: false,
    rawUnsignedTx: r.rawUnsignedTx,
    inputDetails: [{ addressIndex: 0 }],
    tronOp: r.tronOp,
    ...extra,
  });

function expectCode(fn, code, text?: string) {
  let error;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(VaultDescriptorError);
  expect(error.code).toBe(code);
  if (text) expect(error.message).toContain(text);
}

beforeEach(() => {
  m.live = true;
});

describe('TRON vault descriptor family', () => {
  it("is the 'tron' family with the UTXO/EVM signing modes", () => {
    expect(vaultChainFamily('tron')).toBe('tron');
    expect(vaultChainFamily('tronNile')).toBe('tron');
    for (const mode of ['dual', 'key_only', 'wallet_only']) {
      expect(isValidSigningMode('tron', mode)).toBe(true);
    }
    expect(isValidSigningMode('tron', 'sol_dual')).toBe(false);
    expect(isValidSigningMode('tron', null)).toBe(false);
  });

  it('caps a vault at 40 leaves: 20 members dual, 40 single-device', () => {
    expect(maxSignersFor('tron', 'dual')).toBe(20);
    expect(maxSignersFor('tron', 'key_only')).toBe(40);
    expect(maxSignersFor('tron', 'wallet_only')).toBe(40);
  });

  it('verifies a real descriptor through the real gate', () => {
    const verified = verify();
    expect(verified.family).toBe('tron');
    expect(verified.requiredSigners).toBe(2);
    expect(verified.totalSigners).toBe(2);
  });

  it('derives the dual 2-of-2 vector: signers, threshold 2 × M, address', () => {
    const derived = deriveVaultAddressFromDescriptor(
      verify().descriptor,
      DUAL.vaultIndex,
      DUAL.addressIndex,
    );
    expect(derived.tronSigners).toEqual(DUAL.signers);
    expect(derived.tronThreshold).toBe(DUAL.threshold);
    expect(derived.tronThreshold).toBe(4);
    expect(derived.address).toBe(DUAL.address);
  });

  it('derives the single-device 2-of-3 vector: one leaf per member, threshold M', () => {
    const fixture = single();
    const derived = deriveVaultAddressFromDescriptor(
      verify(fixture).descriptor,
      SINGLE.vaultIndex,
      SINGLE.addressIndex,
    );
    expect(derived.tronSigners).toEqual(SINGLE.signers);
    expect(derived.tronThreshold).toBe(2);
    expect(derived.address).toBe(SINGLE.address);
  });

  it('key_only uses the key leaves only', () => {
    const fixture = tronDescriptor({
      members: [MEMBER_A, MEMBER_B],
      requiredSigners: 2,
      signingMode: 'key_only',
    });
    const derived = deriveVaultAddressFromDescriptor(fixture.descriptor, 0, 0);
    expect(derived.tronSigners).toHaveLength(2);
    expect(derived.tronThreshold).toBe(2);
    // the key leaves of A (Kk) and B (Z) are a subset of the dual vector's
    for (const signer of derived.tronSigners) {
      expect(DUAL.signers).toContain(signer);
    }
    expect(derived.address).not.toBe(DUAL.address);
  });

  it('a different address index is a different vault', () => {
    const d = verify().descriptor;
    expect(deriveVaultAddressFromDescriptor(d, 0, 1).address).not.toBe(
      DUAL.address,
    );
  });

  it('compares TRON addresses case-sensitively (base58)', () => {
    expect(vaultAddressesEqual('tron', DUAL.address, DUAL.address)).toBe(true);
    expect(
      vaultAddressesEqual('tron', DUAL.address, DUAL.address.toLowerCase()),
    ).toBe(false);
    expect(
      vaultAddressesEqual('tron', DUAL.address, DUAL.address.toUpperCase()),
    ).toBe(false);
  });
});

describe('TRON per-request gate (checkVaultSignRequest)', () => {
  it("accepts the Op of exactly the descriptor's vault", () => {
    const d = verify().descriptor;
    const r = request(DUAL.signers, DUAL.threshold);
    const result = check(d, r, { tronSourceAddress: DUAL.address });
    expect(result.sourceAddress).toBe(DUAL.address);
    expect(result.addressIndex).toBe(0);
  });

  it('refuses a forged signer set that is CREATE2-self-consistent and contains our own leaf', () => {
    const d = verify().descriptor;
    const attacker = T.addressFromPublicKey(
      T.localSigner(new Uint8Array(32).fill(7)).publicKey,
    );
    // our leaf + the attacker's key, threshold 1: the envelope's vault really
    // is the CREATE2 address of ITS signers — it just is not this vault.
    const forged = request([DUAL.signers[1], attacker], 1);
    expect(forged.vault).not.toBe(DUAL.address);
    expectCode(() => check(d, forged), 'derivation_mismatch', 'signers');
  });

  it('refuses the right signers under a wrong threshold (self-consistent vault)', () => {
    const d = verify().descriptor;
    const weaker = request(DUAL.signers, 2);
    expectCode(() => check(d, weaker), 'derivation_mismatch', 'threshold');
  });

  it('refuses the right signers and threshold with another vault address', () => {
    const d = verify().descriptor;
    const r = request(DUAL.signers, DUAL.threshold, { vault: SINGLE.address });
    expectCode(() => check(d, r), 'derivation_mismatch', 'vault');
  });

  it('refuses a source address that is not the derived vault', () => {
    const d = verify().descriptor;
    const r = request(DUAL.signers, DUAL.threshold);
    expectCode(
      () => check(d, r, { tronSourceAddress: SINGLE.address }),
      'derivation_mismatch',
      'source address',
    );
    expectCode(
      () => check(d, r, { tronSourceAddress: DUAL.address.toLowerCase() }),
      'derivation_mismatch',
      'source address',
    );
  });

  it('refuses a digest that is not the digest of the Op for this vault', () => {
    const d = verify().descriptor;
    const r = request(DUAL.signers, DUAL.threshold);
    expectCode(
      () => check(d, { ...r, rawUnsignedTx: '0x' + '11'.repeat(32) }),
      'derivation_mismatch',
      'digest',
    );
  });

  it('refuses another network, a missing Op and unsorted signers', () => {
    const d = verify().descriptor;
    expectCode(
      () =>
        check(d, request(DUAL.signers, DUAL.threshold, { network: 'nile' })),
      'derivation_mismatch',
      'network',
    );
    expectCode(
      () =>
        check(d, { tronOp: undefined, rawUnsignedTx: '0x' + '11'.repeat(32) }),
      'derivation_mismatch',
      'no TRON operation',
    );
    const r = request(DUAL.signers, DUAL.threshold, {
      signers: [...DUAL.signers].reverse(),
    });
    expectCode(() => check(d, r), 'derivation_mismatch', 'signers');
  });

  it('refuses a descriptor of the wrong mode for this Op', () => {
    // The Op is the dual vault's; the descriptor says key_only (same members).
    const keyOnly = tronDescriptor({
      members: [MEMBER_A, MEMBER_B],
      requiredSigners: 2,
      signingMode: 'key_only',
    });
    const r = request(DUAL.signers, DUAL.threshold);
    expectCode(
      () => check(keyOnly.descriptor, r),
      'derivation_mismatch',
      'signers',
    );
  });

  it('keeps TRON message signing refused', () => {
    const d = verify().descriptor;
    expectCode(
      () =>
        checkVaultSignRequest(d, {
          isMessageSign: true,
          rawUnsignedTx: '0x' + '11'.repeat(32),
          inputDetails: [{ addressIndex: 0 }],
        }),
      'derivation_mismatch',
      'EVM-only',
    );
  });

  it('checkTronOpAgainstDescriptor refuses a non-TRON descriptor', () => {
    const d = { ...verify().descriptor, chain: 'btc' };
    expectCode(
      () => checkTronOpAgainstDescriptor(d, '{}', '0x', undefined, 0),
      'derivation_mismatch',
    );
  });
});

describe('backend-shaped single-device descriptors (unused side present)', () => {
  // relay-enterprise stores both xpubs and both attestations of every signer
  // in every mode; the hash covers them. The wallet treats the unused side
  // exactly as it does for UTXO/EVM single-device vaults (vd-vectors
  // flux-p2sh-key_only-2of3 carries both sides too): ignored for derivation
  // and attestation, except that OUR OWN entry must name this device's xpub.
  const walletOnly = (over = {}) =>
    tronDescriptor({
      members: [MEMBER_A, MEMBER_B, MEMBER_C],
      requiredSigners: 2,
      signingMode: 'wallet_only',
      bothSides: true,
      ...over,
    });
  const keyOnly = (over = {}) =>
    tronDescriptor({
      members: [MEMBER_A, MEMBER_B],
      requiredSigners: 2,
      signingMode: 'key_only',
      bothSides: true,
      ...over,
    });
  const keyOnlyNullSide = () =>
    tronDescriptor({
      members: [MEMBER_A, MEMBER_B],
      requiredSigners: 2,
      signingMode: 'key_only',
    });

  it('the fixtures really carry both sides, and hash differently from the null-side form', () => {
    for (const fixture of [walletOnly(), keyOnly()]) {
      for (const member of fixture.descriptor.members) {
        expect(member.xpubWallet).toBeTruthy();
        expect(member.xpubKey).toBeTruthy();
        expect(member.walletXpubSignature).toBeTruthy();
        expect(member.keyXpubSignature).toBeTruthy();
      }
    }
    expect(walletOnly().hash).not.toBe(single().hash);
    expect(keyOnly().hash).not.toBe(keyOnlyNullSide().hash);
  });

  it('wallet_only: accepted, derived from the wallet leaves only (the shared vector)', () => {
    const verified = verify(walletOnly());
    expect(verified.family).toBe('tron');
    const derived = deriveVaultAddressFromDescriptor(verified.descriptor, 0, 0);
    expect(derived.tronSigners).toEqual(SINGLE.signers);
    expect(derived.tronThreshold).toBe(2);
    expect(derived.address).toBe(SINGLE.address);
  });

  it('key_only: accepted, derived from the key leaves only (same vault as the null-side form)', () => {
    const fixture = keyOnly();
    // our own (unused) wallet xpub is present: it must be this device's
    const verified = verify(fixture);
    const derived = deriveVaultAddressFromDescriptor(verified.descriptor, 0, 0);
    const reference = deriveVaultAddressFromDescriptor(
      keyOnlyNullSide().descriptor,
      0,
      0,
    );
    expect(derived.tronSigners).toEqual(reference.tronSigners);
    expect(derived.tronThreshold).toBe(2);
    expect(derived.address).toBe(reference.address);
    expect(derived.address).not.toBe(DUAL.address);
  });

  it('the per-request gate accepts the Op of such a vault and refuses the dual one', () => {
    const d = verify(keyOnly()).descriptor;
    const derived = deriveVaultAddressFromDescriptor(d, 0, 0);
    const own = request(derived.tronSigners, derived.tronThreshold);
    expect(check(d, own).sourceAddress).toBe(derived.address);
    // all four leaves (as if the unused side counted) is NOT this vault
    expectCode(
      () => check(d, request(DUAL.signers, DUAL.threshold)),
      'derivation_mismatch',
      'signers',
    );
  });

  it.each([
    ['wallet_only', 'xpubWallet', 'walletXpubSignature', walletOnly],
    ['key_only', 'xpubKey', 'keyXpubSignature', keyOnly],
  ])(
    '%s: refused when the USED side is missing or badly attested',
    (_mode, xpubField, sigField, make) => {
      const other = (d) =>
        d.members.find((mm) => mm.wkIdentity !== wkIdentityOf(MEMBER_A));
      // used xpub missing
      expectCode(
        () =>
          verify(
            make({
              mutate: (d) => {
                other(d)[xpubField] = null;
              },
            }),
          ),
        'malformed',
        'xpub is missing',
      );
      // used attestation missing
      expectCode(
        () =>
          verify(
            make({
              mutate: (d) => {
                other(d)[sigField] = null;
              },
            }),
          ),
        'attestation_invalid',
      );
      // used attestation is another member's (valid signature, wrong signer)
      expectCode(
        () =>
          verify(
            make({
              mutate: (d) => {
                const mine = d.members.find(
                  (mm) => mm.wkIdentity === wkIdentityOf(MEMBER_A),
                );
                other(d)[sigField] = mine[sigField];
              },
            }),
          ),
        'attestation_invalid',
      );
      // used xpub swapped for another key (attestation no longer covers it)
      expectCode(
        () =>
          verify(
            make({
              mutate: (d) => {
                other(d)[xpubField] = tronAccountXpub(W, 'tron', 101);
              },
            }),
          ),
        'attestation_invalid',
      );
    },
  );

  it("key_only: our own unused wallet xpub must still be this device's", () => {
    expectCode(
      () =>
        verify(
          keyOnly({
            mutate: (d) => {
              const mine = d.members.find(
                (mm) => mm.wkIdentity === wkIdentityOf(MEMBER_A),
              );
              mine.xpubWallet = tronAccountXpub(W, 'tron', 101);
            },
          }),
        ),
      'xpub_mismatch',
    );
  });

  it("another member's unused side does not affect the vault (ignored, as for UTXO/EVM)", () => {
    const tampered = keyOnly({
      mutate: (d) => {
        const other = d.members.find(
          (mm) => mm.wkIdentity !== wkIdentityOf(MEMBER_A),
        );
        other.walletXpubSignature = null;
      },
    });
    const verified = verify(tampered);
    expect(
      deriveVaultAddressFromDescriptor(verified.descriptor, 0, 0).address,
    ).toBe(
      deriveVaultAddressFromDescriptor(keyOnlyNullSide().descriptor, 0, 0)
        .address,
    );
  });
});

describe('TRON not live (SDK pins null) — fail closed', () => {
  it('the gate refuses the descriptor with a clear reason', () => {
    const fixture = dual();
    m.live = false;
    expectCode(
      () => verify(fixture),
      'unsupported',
      'TRON vaults are not live',
    );
  });

  it('address derivation refuses instead of guessing', () => {
    const fixture = dual();
    m.live = false;
    expectCode(
      () => deriveVaultAddressFromDescriptor(fixture.descriptor, 0, 0),
      'unsupported',
      'TRON vaults are not live',
    );
  });

  it('the per-request gate refuses too', () => {
    const fixture = dual();
    const r = request(DUAL.signers, DUAL.threshold);
    m.live = false;
    expectCode(
      () => check(fixture.descriptor, r),
      'unsupported',
      'TRON vaults are not live',
    );
  });

  it('tronNile is unpinned, so its descriptors are refused', () => {
    const fixture = tronDescriptor({
      members: [MEMBER_A, MEMBER_B],
      requiredSigners: 2,
      chain: 'tronNile',
    });
    expectCode(
      () =>
        verifyVaultDescriptor(
          fixture.descriptor,
          fixture.hash,
          wkIdentityOf(MEMBER_A),
          'wallet',
          tronAccountXpub(W, 'tronNile'),
        ),
      'unsupported',
      'TRON vaults are not live',
    );
  });
});
