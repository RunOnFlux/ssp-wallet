// @ts-nocheck test helper
/**
 * Real, attested TRON vault descriptors for tests, built from the mnemonics of
 * the cross-repo vectors (~/repos/tron-ssp-vectors.json): every member has a
 * genuine WK identity and genuine `SSP_VAULT_XPUB:…` attestations, so a
 * descriptor from here passes the REAL gate (verifyVaultDescriptor) — nothing
 * is mocked out.
 *
 *   member A: wallet W,  key Kk
 *   member B: wallet S3, key Z
 *   member C: wallet Kk, key S3   (only for the single-device 2-of-3 vector)
 */
import utxolib from '@runonflux/utxo-lib';
import {
  computeVaultDescriptorHash,
  parseVaultDescriptor,
  vaultXpubAttestationMessage,
  wkIdentityOfPubKeys,
} from '../../src/lib/vaultDescriptor';
import { signMessage } from '../../src/lib/relayAuth';
import {
  generateAddressKeypair,
  getMasterXpriv,
  getMasterXpub,
} from '../../src/lib/wallet';

export const W =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
export const Kk =
  'legal winner thank year wave sausage worth useful legal winner thank yellow';
export const S3 =
  'letter advice cage absurd amount doctor acoustic avoid letter advice cage above';
export const Z = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong';

export const TRON_TEST_ORG = 100;

/** A device's identity key (the WK identity leaf, m/48'/0'/0'/2'/10/0). */
const identityKey = (mnemonic: string) =>
  generateAddressKeypair(
    getMasterXpriv(mnemonic, 48, 0, 0, 'p2wsh', 'btc'),
    10,
    0,
    'btc',
  );

/** A device's TRON vault account xpub, m/48'/195'/org'/0'. */
export const tronAccountXpub = (
  mnemonic: string,
  chain = 'tron',
  orgIndex = TRON_TEST_ORG,
) =>
  getMasterXpub(
    mnemonic,
    48,
    chain === 'tronNile' ? 1 : 195,
    orgIndex,
    'p2sh',
    chain,
  );

export interface TestMember {
  wallet: string;
  key: string;
}

export const MEMBER_A: TestMember = { wallet: W, key: Kk };
export const MEMBER_B: TestMember = { wallet: S3, key: Z };
export const MEMBER_C: TestMember = { wallet: Kk, key: S3 };

export function wkIdentityOf(member: TestMember): string {
  return wkIdentityOfPubKeys(
    identityKey(member.wallet).pubKey,
    identityKey(member.key).pubKey,
    utxolib.networks.bitcoin,
  );
}

/**
 * A descriptor + hash over `members` (sorted by WK identity, as the backend
 * sorts them). `mutate` edits the descriptor before it is hashed, so a
 * deliberate change still carries a matching hash and only the targeted check
 * can refuse it.
 */
export function tronDescriptor(p: {
  members: TestMember[];
  requiredSigners: number;
  signingMode?: 'dual' | 'key_only' | 'wallet_only';
  chain?: string;
  orgIndex?: number;
  vaultIndex?: number;
  vaultId?: string;
  /**
   * Backend shape: relay-enterprise stores BOTH xpubs and BOTH attestations
   * of every signer in every mode, so a single-device descriptor carries the
   * unused side too (non-null, validly attested).
   */
  bothSides?: boolean;
  mutate?: (d: Record<string, unknown>) => void;
}) {
  const chain = p.chain ?? 'tron';
  const orgIndex = p.orgIndex ?? TRON_TEST_ORG;
  const mode = p.signingMode ?? 'dual';
  const members = p.members
    .map((member) => {
      const walletId = identityKey(member.wallet);
      const keyId = identityKey(member.key);
      const xpubWallet =
        mode === 'key_only' && !p.bothSides
          ? null
          : tronAccountXpub(member.wallet, chain, orgIndex);
      const xpubKey =
        mode === 'wallet_only' && !p.bothSides
          ? null
          : tronAccountXpub(member.key, chain, orgIndex);
      return {
        wkIdentity: wkIdentityOf(member),
        walletPubKey: walletId.pubKey,
        keyPubKey: keyId.pubKey,
        xpubWallet,
        xpubKey,
        walletXpubSignature: xpubWallet
          ? signMessage(
              vaultXpubAttestationMessage(
                'wallet',
                xpubWallet,
                chain,
                orgIndex,
              ),
              walletId.privKey,
              'btc',
            )
          : null,
        keyXpubSignature: xpubKey
          ? signMessage(
              vaultXpubAttestationMessage('key', xpubKey, chain, orgIndex),
              keyId.privKey,
              'btc',
            )
          : null,
      };
    })
    .sort((a, b) => (a.wkIdentity < b.wkIdentity ? -1 : 1));
  const descriptor: Record<string, unknown> = {
    v: 1,
    orgId: '66f1a0000000000000000064',
    vaultId:
      p.vaultId ??
      `66f1a00000000000000001${chain === 'tron' ? '0' : '1'}${
        { dual: '0', key_only: '1', wallet_only: '2' }[mode]
      }`,
    orgIndex,
    vaultIndex: p.vaultIndex ?? 0,
    chain,
    signingMode: mode,
    requiredSigners: p.requiredSigners,
    members,
  };
  p.mutate?.(descriptor);
  return {
    descriptor,
    hash: computeVaultDescriptorHash(parseVaultDescriptor(descriptor)),
  };
}
