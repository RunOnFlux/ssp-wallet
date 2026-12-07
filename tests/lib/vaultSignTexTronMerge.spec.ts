/**
 * EnterpriseVaultSignTx carries two recipient features that meet in the same
 * few lines: Zcash TEX labelling (ZIP 320, master) and the TRON recipient
 * display (address highlight, per-recipient asset, vault self-calls with no
 * recipient). These tests pin that both survive together:
 *  - labelTexRecipients leaves TRON recipients — and every extra field of a
 *    recipient — untouched, and still relabels a Zcash TEX recipient;
 *  - the sign screen applies the TEX labelling to the typed recipient list,
 *    refuses an unpaid TEX recipient BEFORE the zero-recipient rule, and keeps
 *    the TRON exemption on that rule, at receipt and at sign time;
 *  - the recipient box renders the TRON highlight, the TEX note and the TRON
 *    self-call / per-asset amount.
 */
import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { labelTexRecipients } from '../../src/lib/zcashTex';
import type { VaultDecodedRecipient } from '../../src/lib/transactions';

// ZIP 320 test vector: the same 20-byte key hash as t1… and tex1….
const T_ADDR = 't1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC';
const TEX_ADDR = 'tex1s2rt77ggv6q989lr49rkgzmh5slsksa9khdgte';

const source = readFileSync(
  new URL(
    '../../src/components/EnterpriseVaultSignTx/EnterpriseVaultSignTx.tsx',
    import.meta.url,
  ),
  'utf8',
);

describe('labelTexRecipients with TRON-shaped recipients', () => {
  const tron: VaultDecodedRecipient[] = [
    {
      address: 'TGjtodRV2nm6tQd9hsxiecLNN9QmhhVbbD',
      amount: '25000000',
      symbol: 'USDT',
      decimals: 6,
      tokenContract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    },
    {
      address: 'TFYDwwuj2h6CUXVMHKkAzKFThKjiXHeysr',
      amount: '0',
      symbol: 'TRX',
      decimals: 6,
      label: 'invalidateNonces(word 0, mask 0x800)',
    },
  ];

  it.each(['tron', 'tronNile', ''])(
    'is a no-op for libid %j: same list, nothing unpaid',
    (libid) => {
      const out = labelTexRecipients(
        tron,
        tron.map((r) => r.address),
        libid,
      );
      expect(out.recipients).toBe(tron);
      expect(out.unpaid).toEqual([]);
    },
  );

  it('an empty recipient list (TRON self-call only Op) stays empty and unblocked', () => {
    const out = labelTexRecipients([] as VaultDecodedRecipient[], [], 'tron');
    expect(out.recipients).toEqual([]);
    expect(out.unpaid).toEqual([]);
  });

  it('on Zcash it relabels the TEX recipient and keeps every other field', () => {
    const outputs: VaultDecodedRecipient[] = [
      { address: T_ADDR, amount: '1000', symbol: 'ZEC', decimals: 8 },
    ];
    const out = labelTexRecipients(outputs, [TEX_ADDR], 'zcash');
    expect(out.unpaid).toEqual([]);
    expect(out.recipients).toEqual([
      {
        address: TEX_ADDR,
        transparentAddress: T_ADDR,
        amount: '1000',
        symbol: 'ZEC',
        decimals: 8,
      },
    ]);
  });

  it('on Zcash a named TEX recipient that no output pays is reported', () => {
    const out = labelTexRecipients(
      [{ address: 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs', amount: '1' }],
      [TEX_ADDR],
      'zcash',
    );
    expect(out.unpaid).toEqual([TEX_ADDR]);
  });
});

describe('EnterpriseVaultSignTx keeps TEX labelling and the TRON rules together', () => {
  it('labels the typed recipient list, so TRON fields reach the render', () => {
    expect(source).toContain(
      'const decodedRecipients: VaultDecodedRecipient[] = vaultUtxo',
    );
    expect(source).toMatch(
      /const texLabels = labelTexRecipients\(\s*decodedRecipients,/,
    );
    expect(source).toContain('const displayRecipients = texLabels.recipients;');
  });

  it('refuses an unpaid TEX recipient before the zero-recipient rule, which exempts TRON', () => {
    const reason = source.slice(
      source.indexOf('const signBlockReason: string | null = (() => {'),
      source.indexOf('const signPending ='),
    );
    const tex = reason.indexOf('texLabels.unpaid.length > 0');
    const noRecipients = reason.indexOf(
      'decodedTx.recipients.length === 0 && !isTronChain',
    );
    expect(tex).toBeGreaterThan(-1);
    expect(noRecipients).toBeGreaterThan(tex);
    expect(reason).toContain("'home:enterpriseVaultSignTx.err_tex_not_paid'");
    // no un-exempted zero-recipient rule is left anywhere (receipt or sign time)
    expect(source).not.toMatch(/recipients\.length === 0\)/);
    expect(
      source.match(/recipients\.length === 0 && !isTronChain/g),
    ).toHaveLength(2);
  });

  it('handleSign cannot run while a TEX recipient is unpaid', () => {
    expect(source).toContain(
      'const signDisabled = !!signBlockReason || signPending;',
    );
    const handleSign = source.slice(
      source.indexOf('const handleSign = async'),
      source.indexOf('const handleCancel = () =>'),
    );
    expect(handleSign.indexOf('if (signDisabled) return;')).toBeGreaterThan(-1);
    expect(handleSign.indexOf('if (signDisabled) return;')).toBeLessThan(
      handleSign.indexOf('deriveVaultKeypair('),
    );
  });

  it('the recipient box renders the TRON highlight, the TEX note and the TRON amount forms', () => {
    const box = source.slice(
      source.indexOf('{displayRecipients.map((recipient, index) => ('),
      source.indexOf('{/* VD-4: outputs that pay this vault'),
    );
    const highlight = box.indexOf(
      '<HighlightedAddress address={recipient.address} />',
    );
    const texNote = box.indexOf('recipient.transparentAddress && (');
    const selfCall = box.indexOf('recipient.label ? (');
    const tronAmount = box.indexOf('isTronChain && recipient.decimals != null');
    expect(highlight).toBeGreaterThan(-1);
    expect(texNote).toBeGreaterThan(highlight);
    expect(selfCall).toBeGreaterThan(texNote);
    expect(tronAmount).toBeGreaterThan(selfCall);
    expect(box).toContain('data-testid="vault-sign-tex-transparent"');
    expect(box).toContain("'home:enterpriseVaultSignTx.tex_address_note'");
    expect(box).toContain(': renderAmount(recipient.amount)}');
    // the amount is rendered once per recipient, not twice
    expect(box.match(/renderAmount\(recipient\.amount\)/g)).toHaveLength(1);
    expect(source).not.toMatch(/^(<<<<<<<|=======|>>>>>>>)/m);
  });
});
