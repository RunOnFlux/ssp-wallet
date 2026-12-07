/**
 * SendFlow — the unified 3-step send experience (compose → review → approve)
 * replacing the legacy Send / SendEVM / SendSOL pages. All three routes
 * (/send, /sendevm, /sendsol) render this page; the per-chain strategy is
 * picked by the active chain's chainType exactly as the navigation did
 * before, so every existing navigate() + location.state contract keeps
 * working (swap prefill, WalletConnect, payment requests, RBF).
 *
 * Chain behavior lives in the strategy hooks (useUtxoSendStrategy /
 * useEvmSendStrategy / useSolSendStrategy) — this page only renders the
 * shared shell: recipient with contacts + QR + identicon, amount with fiat +
 * MAX, message, review card with fee presets, and the untouched ConfirmTxKey
 * handshake for approval.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  Form,
  Button,
  ConfigProvider,
  Input,
  Space,
  Popover,
  Select,
  Segmented,
  Spin,
  Alert,
  theme,
} from 'antd';
import {
  BookUser as BookUserIcon,
  CircleHelp as CircleHelpIcon,
  Scan as ScanIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import PageHeader from '../../components/PageHeader/PageHeader';
import { useThemeMode } from '../../contexts/ThemeContext';
import SspConnect from '../../components/SspConnect/SspConnect';
import QRScanner, {
  isQrScanSupported,
} from '../../components/QRScanner/QRScanner';
import Identicon from '../../components/Identicon/Identicon';
import WalletSwitcher from '../../components/WalletSwitcher/WalletSwitcher';
import { useAppSelector } from '../../hooks';
import { formatFiatWithSymbol } from '../../lib/currency';
import { sspConfig } from '@storage/ssp';
import { blockchains } from '@storage/blockchains';
import { getDisplayName } from '../../storage/walletNames';
import {
  sendStepReducer,
  sendStepIndex,
  type SendStep,
} from '../../lib/sendStrategies/machine';
import { parseAmount } from '../../lib/sendStrategies/amount';
import type { FeePresetKey } from '../../lib/sendStrategies/utxo';
import { toast } from '../../lib/toast';
import { truncateAddress } from '../../lib/addressDisplay';
import { addressFromScannedQr } from '../../lib/addressValidation';
import type { SendStrategyView } from './types';
import { useUtxoSendStrategy } from './useUtxoSendStrategy';
import { useEvmSendStrategy } from './useEvmSendStrategy';
import { useSolSendStrategy } from './useSolSendStrategy';
import { useTronSendStrategy } from './useTronSendStrategy';
import './SendFlow.css';

interface contactOption {
  label: string;
  index?: string;
  value: string;
}

interface contactsInterface {
  label: string;
  options: contactOption[];
}

type StrategyChainType = SendStrategyView['chainType'];

const STRATEGY_HOOKS: Record<StrategyChainType, () => SendStrategyView> = {
  utxo: useUtxoSendStrategy,
  evm: useEvmSendStrategy,
  sol: useSolSendStrategy,
  tron: useTronSendStrategy,
};

/**
 * Inline-error red. antd's colorError (#ef4444) clears 4.5:1 on the dark page
 * (#0c0a09 → 5.25:1) but only 3.6:1 on the light one (#fafaf9), so the light
 * theme steps down the ramp to #b91c1c (6.2:1) — no single red clears 4.5:1
 * against both page backgrounds.
 */
const ERROR_TEXT_COLOR = { dark: '#ef4444', light: '#b91c1c' } as const;

/**
 * Surface tokens for the fee-preset Segmented. antd derives its trackBg from
 * colorBgLayout, which IS the page background in this theme, so the control
 * shipped with no visible track and its unselected option rendered in the
 * exact colour of the caption above it. trackBg/itemSelectedBg give it a track
 * and a readable thumb; the 1px border is what carries the ≥3:1 boundary
 * WCAG 1.4.11 wants, since no fill can reach 3:1 against a near-black page.
 * #78716c is the one neutral that clears it on BOTH pages (4.12:1 on #0c0a09,
 * 4.59:1 on #fafaf9).
 */
const SEGMENTED_BORDER_COLOR = '#78716c';
const SEGMENTED_TOKENS = {
  dark: {
    trackBg: '#141312',
    itemColor: '#a8a29e',
    itemSelectedBg: '#78716c',
    itemSelectedColor: '#fafaf9',
  },
  light: {
    trackBg: '#d6d3d1',
    itemColor: '#57534e',
    itemSelectedBg: '#ffffff',
    itemSelectedColor: '#1c1917',
  },
} as const;

/** Ties the amount field to its inline error message for screen readers. */
const AMOUNT_ERROR_ID = 'send-amount-error';

function SendFlow() {
  const { activeChain } = useAppSelector((state) => state.sspState);
  const { walletInUse } = useAppSelector((state) => state[activeChain]);
  // UTXO chains carry no chainType; TRON ('tron') gets its own strategy and
  // must never fall through to the utxolib one.
  const chainType = (blockchains[activeChain].chainType ??
    'utxo') as StrategyChainType;
  // Keying by chainType keeps the strategy hook identity stable per mount;
  // keying by walletInUse remounts the whole flow when the user switches the
  // sending wallet in place (the "From" row), so every strategy re-reads
  // balances/utxos for the new wallet instead of carrying stale state.
  return (
    <SendFlowInner key={`${chainType}-${walletInUse}`} chainType={chainType} />
  );
}

function SendFlowInner({ chainType }: { chainType: StrategyChainType }) {
  const { token } = theme.useToken();
  const { isDark } = useThemeMode();
  const { t } = useTranslation(['send', 'common', 'home']);
  const strategy = STRATEGY_HOOKS[chainType]();
  const { activeChain } = useAppSelector((state) => state.sspState);
  const { wallets, walletInUse } = useAppSelector(
    (state) => state[activeChain],
  );
  const { contacts } = useAppSelector((state) => state.contacts);
  const walletNames = useAppSelector(
    (state) => state.walletNames?.chains[activeChain] || {},
  );

  const [step, setStep] = useState<SendStep>('compose');
  const [openQrScanner, setOpenQrScanner] = useState(false);
  const [openWalletSwitcher, setOpenWalletSwitcher] = useState(false);

  // The sending wallet, made visible and changeable in place. The legacy
  // pages relied on the Home switcher for this, which left the Send screen
  // with no indication of WHICH address the funds leave from.
  const senderAddress = wallets[walletInUse]?.address ?? '';
  const senderLabel =
    walletNames[walletInUse] || getDisplayName(activeChain, walletInUse);

  // EVM: check the transaction with the bundler when review opens, and stop
  // the check on going back to compose (re-entering review checks again).
  useEffect(() => {
    if (step === 'review') {
      strategy.preflight?.start();
    } else if (step === 'compose') {
      strategy.preflight?.stop();
    }
  }, [step]);
  // Show the "Checking" step only when the answer is not instant, so a fast
  // bundler goes straight to the result without a flash.
  const preflightStatus = strategy.preflight?.status ?? 'idle';
  const [showChecking, setShowChecking] = useState(false);
  useEffect(() => {
    if (preflightStatus !== 'checking') {
      setShowChecking(false);
      return;
    }
    const timer = setTimeout(() => setShowChecking(true), 300);
    return () => clearTimeout(timer);
  }, [preflightStatus]);

  // Approve step tracks the ConfirmTxKey handshake modal.
  useEffect(() => {
    setStep((current) =>
      sendStepReducer(current, {
        type: strategy.approveActive ? 'APPROVE_OPEN' : 'APPROVE_CLOSED',
      }),
    );
  }, [strategy.approveActive]);

  // Contacts + own-wallets dropdown — lifted from the legacy pages
  // (identical logic in all three). Contacts double as "recent recipients":
  // every successful send saves the receiver (dated when unnamed).
  const contactsItems: contactsInterface[] = useMemo(() => {
    const wItems: contactOption[] = [];
    Object.keys(wallets).forEach((wallet) => {
      const customName = walletNames[wallet];
      const walletName = getDisplayName(activeChain, wallet);

      const wal = {
        value: wallets[wallet].address,
        index: wallet,
        label: customName || walletName,
      };
      wItems.push(wal);
    });
    wItems.sort((a, b) => {
      if (!a.index || !b.index) return 0;
      if (+a.index.split('-')[1] < +b.index.split('-')[1]) return -1;
      if (+a.index.split('-')[1] > +b.index.split('-')[1]) return 1;
      return 0;
    });
    wItems.sort((a, b) => {
      if (!a.index || !b.index) return 0;
      if (+a.index.split('-')[0] < +b.index.split('-')[0]) return -1;
      if (+a.index.split('-')[0] > +b.index.split('-')[0]) return 1;
      return 0;
    });
    const sendContacts: contactsInterface[] = [];
    const contactsOptions: contactOption[] = [];
    contacts[activeChain]?.forEach((contact) => {
      const option = {
        label:
          contact.name ||
          new Date(contact.id).toLocaleDateString() +
            ' ' +
            new Date(contact.id).toLocaleTimeString(),
        value: contact.address,
      };
      contactsOptions.push(option);
    });
    if (contactsOptions.length > 0) {
      sendContacts.push({
        label: 'Contacts',
        options: contactsOptions,
      });
    }
    sendContacts.push({
      label: t('common:my_wallets'),
      options: wItems,
    });
    return sendContacts;
  }, [wallets, activeChain, contacts, walletNames, t]);

  const recipientName = useMemo(() => {
    const receiver = strategy.receiver.value;
    if (!receiver) return null;
    const contact = contacts[activeChain]?.find(
      (c) => c.address === receiver && c.name,
    );
    if (contact?.name) return contact.name;
    const ownWallet = Object.keys(wallets).find(
      (w) => wallets[w].address === receiver,
    );
    if (ownWallet) {
      return walletNames[ownWallet] || getDisplayName(activeChain, ownWallet);
    }
    return null;
  }, [strategy.receiver.value, contacts, wallets, walletNames, activeChain]);

  // The amount field's only "error" state across all three strategies is
  // "amount (+ fee) exceeds the available balance". It used to render as a bare
  // red border with no message and Continue stayed fully enabled — the visual
  // state and the affordance now agree, and the reason is spelled out.
  const amountError = strategy.amount.status === 'error';
  const errorColor = ERROR_TEXT_COLOR[isDark ? 'dark' : 'light'];

  const handleContinue = () => {
    const error = strategy.validateCompose();
    if (error) {
      void toast.open({ type: 'error', content: error });
      return;
    }
    setStep((current) =>
      sendStepReducer(current, { type: 'CONTINUE', composeError: error }),
    );
  };

  const handleBack = () => {
    setStep((current) => sendStepReducer(current, { type: 'BACK' }));
  };

  const presetLabel = (key: FeePresetKey): string =>
    t(`send:fee_preset_${key}`);

  const presetEta = (key: FeePresetKey): string => {
    if (key === 'custom') {
      return t('send:eta_custom');
    }
    const etaKeys = {
      utxo: {
        slow: t('send:eta_utxo_slow'),
        normal: t('send:eta_utxo_normal'),
        fast: t('send:eta_utxo_fast'),
      },
      evm: {
        slow: t('send:eta_evm_slow'),
        normal: t('send:eta_evm_normal'),
        fast: t('send:eta_evm_fast'),
      },
      sol: {
        slow: t('send:eta_sol_normal'),
        normal: t('send:eta_sol_normal'),
        fast: t('send:eta_sol_normal'),
      },
      tron: {
        slow: t('send:eta_tron'),
        normal: t('send:eta_tron'),
        fast: t('send:eta_tron'),
      },
    } as const;
    return etaKeys[chainType][key];
  };

  // Fiat for a preset fee via the same rate path the strategies use
  // (crypto rate × fiat rate — fees are always in the native asset).
  const { cryptoRates, fiatRates } = useAppSelector(
    (state) => state.fiatCryptoRates,
  );
  const presetFiat = (feeAmount: string | null): string | null => {
    if (feeAmount === null) return null;
    const numeric = parseAmount(feeAmount || '0');
    if (!numeric || numeric.lte(0)) return null;
    const cr = cryptoRates[activeChain] ?? 0;
    const fi = fiatRates[sspConfig().fiatCurrency] ?? 0;
    if (!cr || !fi) return null;
    return formatFiatWithSymbol(numeric.multipliedBy(cr).multipliedBy(fi));
  };

  // The currently-selected preset (for the compact fee readout on the form).
  const activePreset =
    strategy.feePresets.find((p) => p.key === strategy.selectedPreset) ?? null;

  const selectedTitleStep = strategy.approveActive ? 'approve' : step;
  const stepLabels: Record<SendStep, string> = {
    compose: t('send:step_details'),
    review: t('send:step_review'),
    approve: t('send:step_approve'),
  };

  const rbfContent = (
    <div>
      <p>{t('home:transactionsTable.replace_by_fee_desc')}</p>
      <p>{t('home:transactionsTable.replace_by_fee_desc_b')}</p>
      <p>{t('send:replace_by_fee_stop')}</p>
    </div>
  );

  return (
    <div className="flow-page">
      {/* Slim v2 chrome: back chevron + title + static chain pill. The send
          flow is chain-bound mid-flow, so chain context is shown but never
          switchable here; wallet switching and the old Navbar burger
          utilities are reachable via the shell after backing out. */}
      <PageHeader title={strategy.headerTitle || t('send:send')} chainPill />

      {/* Step progress — Details · Review · Approve */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          gap: 6,
          margin: '4px 0 12px',
        }}
        aria-label={stepLabels[selectedTitleStep]}
      >
        {(['compose', 'review', 'approve'] as SendStep[]).map((s, i) => {
          const activeIndex = sendStepIndex(selectedTitleStep);
          const isDone = i < activeIndex;
          const isActive = i === activeIndex;
          return (
            <div
              key={s}
              style={{ display: 'flex', alignItems: 'center', gap: 6 }}
            >
              {i > 0 && (
                <div
                  style={{
                    width: 24,
                    height: 2,
                    borderRadius: 1,
                    background:
                      isDone || isActive
                        ? token.colorPrimary
                        : token.colorBorderSecondary,
                  }}
                />
              )}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 5,
                }}
              >
                <div
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 4,
                    background:
                      isDone || isActive
                        ? token.colorPrimary
                        : token.colorBorderSecondary,
                  }}
                />
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: isActive ? 600 : 400,
                    color: isActive
                      ? token.colorText
                      : token.colorTextSecondary,
                  }}
                >
                  {stepLabels[s]}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      <Form
        name="sendForm"
        form={strategy.form}
        // Every field here is effectively required; the red asterisks just add
        // noise, so hide them (validation still runs).
        requiredMark={false}
        onFinish={(values) => strategy.onFinish(values)}
        onFinishFailed={(info) => {
          // Some fields (fee, gas components) live behind the Custom preset
          // or are hidden — surface their validation errors via toast so a
          // failed submit is never silent.
          const firstError = info.errorFields?.[0]?.errors?.[0];
          if (firstError) {
            void toast.open({ type: 'error', content: firstError });
          }
        }}
        autoComplete="off"
        layout="vertical"
        style={{ paddingBottom: 16 }}
        data-tutorial="send-form"
      >
        {strategy.hiddenFormContent}

        {/* ============ STEP 1 — COMPOSE ============ */}
        <div style={{ display: step === 'compose' ? 'block' : 'none' }}>
          {strategy.tokenSelect && (
            <Form.Item name="asset" label={t('send:asset')}>
              <Select
                size="large"
                style={{ textAlign: 'left' }}
                popupMatchSelectWidth={false}
                value={strategy.tokenSelect.value}
                onChange={(value: string) =>
                  strategy.tokenSelect?.onChange(value)
                }
                options={strategy.tokenSelect.items}
                disabled={strategy.tokenSelect.disabled}
                dropdownRender={(menu) => <>{menu}</>}
              />
            </Form.Item>
          )}

          {/* Sending-from wallet — always visible, tappable to switch. */}
          <Form.Item label={t('common:from')}>
            <Button
              size="large"
              onClick={() => setOpenWalletSwitcher(true)}
              // Swap flows lock the sender the same way they lock the
              // receiver — the quote is bound to the current wallet.
              disabled={strategy.receiver.disabled}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                textAlign: 'left',
              }}
              title={t('common:change')}
            >
              <span
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  minWidth: 0,
                }}
              >
                <Identicon value={senderAddress} size={20} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {senderLabel} · {truncateAddress(senderAddress)}
                </span>
              </span>
              <span style={{ color: token.colorPrimary, fontSize: 12 }}>
                {t('common:change')}
              </span>
            </Button>
          </Form.Item>

          <Form.Item
            label={t('send:receiver_address')}
            name="receiver"
            rules={[
              { required: true, message: t('send:input_receiver_address') },
            ]}
            validateStatus={strategy.receiver.showError ? 'error' : undefined}
            help={strategy.receiver.errorText ?? undefined}
          >
            <Space.Compact style={{ width: '100%' }}>
              <Input
                size="large"
                value={strategy.receiver.value}
                placeholder={t('send:receiver_address')}
                disabled={strategy.receiver.disabled}
                onChange={(e) => strategy.receiver.set(e.target.value)}
              />
              {isQrScanSupported() && strategy.receiver.qrEnabled && (
                <Button
                  size="large"
                  icon={<ScanIcon />}
                  onClick={() => setOpenQrScanner(true)}
                  title={t('send:scan_qr')}
                  aria-label={t('send:scan_qr')}
                />
              )}
              {/* Contacts + own wallets. SendFlow.css hides the selection item,
                  so the trigger is icon-only — it needs both a recognisable
                  glyph and an explicit accessible name (the hidden item cannot
                  provide one). aria-label lands on the role="combobox" input. */}
              <Select
                size="large"
                className="no-text-select"
                style={{ width: '40px' }}
                defaultValue=""
                value={strategy.receiver.value}
                popupMatchSelectWidth={false}
                onChange={(value: string) => strategy.receiver.set(value)}
                options={contactsItems}
                disabled={strategy.receiver.disabled}
                suffixIcon={<BookUserIcon />}
                title={t('send:contacts_picker')}
                aria-label={t('send:contacts_picker')}
                dropdownRender={(menu) => <>{menu}</>}
              />
            </Space.Compact>
          </Form.Item>
          {/* Recipient preview row. Always mounted with a fixed height and
              only toggled via visibility, so a valid address appearing (e.g.
              picking a contact) never shifts the fields below it. */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              marginTop: -18,
              marginBottom: 12,
              marginLeft: 3,
              fontSize: 12,
              color: token.colorTextSecondary,
              minHeight: 20,
              visibility:
                strategy.receiver.valid && strategy.receiver.value
                  ? 'visible'
                  : 'hidden',
            }}
            aria-hidden={
              strategy.receiver.valid && strategy.receiver.value
                ? undefined
                : true
            }
          >
            {strategy.receiver.valid && strategy.receiver.value ? (
              <>
                <Identicon value={strategy.receiver.value} size={20} />
                <span>
                  {recipientName ? `${recipientName} · ` : ''}
                  {truncateAddress(strategy.receiver.value)}
                </span>
              </>
            ) : null}
          </div>

          <Form.Item
            label={t('send:amount_to_send')}
            name="amount"
            rules={[{ required: true, message: t('send:input_amount') }]}
            validateStatus={strategy.amount.status}
          >
            <Input
              size="large"
              value={strategy.amount.value}
              onChange={(e) => strategy.amount.set(e.target.value)}
              placeholder={t('send:input_amount')}
              suffix={strategy.amount.suffix}
              disabled={strategy.amount.disabled}
              aria-invalid={amountError || undefined}
              aria-describedby={amountError ? AMOUNT_ERROR_ID : undefined}
            />
          </Form.Item>
          {/* The error takes the fiat estimate's slot rather than adding a row:
              the two are mutually exclusive in practice and the amount / Max
              pair below relies on this row's exact height. */}
          {amountError ? (
            <div
              id={AMOUNT_ERROR_ID}
              // Polite, not assertive: a zero-balance wallet is already in this
              // state on load, and aria-invalid + aria-describedby carry the
              // field's status the moment it takes focus.
              role="status"
              style={{
                marginTop: '-22px',
                float: 'left',
                marginLeft: 3,
                maxWidth: '65%',
                fontSize: 12,
                color: errorColor,
                zIndex: 2,
                position: 'relative',
                textAlign: 'left',
              }}
            >
              {t('send:err_amount_exceeds_balance')}
            </div>
          ) : (
            strategy.amount.fiat && (
              <div
                style={{
                  marginTop: '-22px',
                  float: 'left',
                  marginLeft: 3,
                  fontSize: 12,
                  color: token.colorTextSecondary,
                  zIndex: 2,
                  position: 'relative',
                }}
              >
                ≈ {strategy.amount.fiat}
              </div>
            )
          )}
          <Button
            type="text"
            size="small"
            style={{
              marginTop: '-22px',
              float: 'right',
              marginRight: 3,
              fontSize: 12,
              color: token.colorPrimary,
              cursor: strategy.amount.maxDisabled ? 'not-allowed' : 'pointer',
              zIndex: 2,
            }}
            onClick={strategy.amount.onMax}
            disabled={strategy.amount.maxDisabled}
          >
            {t('send:max')}: {strategy.amount.maxDisplay}
          </Button>

          {strategy.message && (
            <Form.Item
              // clear:both resets the floated fiat/Max row above this block.
              style={{ marginTop: '26px', clear: 'both' }}
              label={t('send:message')}
              name="message"
              rules={[{ required: false, message: t('send:include_message') }]}
            >
              <Input
                size="large"
                value={strategy.message.value}
                placeholder={t('send:payment_note')}
                onChange={(e) => strategy.message?.set(e.target.value)}
              />
            </Form.Item>
          )}

          <div style={{ marginTop: strategy.message ? 0 : 30, clear: 'both' }}>
            {strategy.composeExtra}
          </div>

          {/* Network fee — LAST (after the note) so the amount stays the focus.
              Normal single field-gap above it: 0 when a Message field precedes it
              (that Form.Item already carries its own bottom margin), else 24 (the
              composeExtra block above has none). */}
          <div
            style={{
              clear: 'both',
              marginTop: strategy.message ? 0 : 24,
              textAlign: 'left',
            }}
          >
            {/* Fee readout — a quiet caption so the fee stays SECONDARY to the
                amount above it; the segmented toggle keeps the picker to one
                compact row instead of large tiles. */}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
                marginBottom: 8,
              }}
            >
              <span style={{ fontSize: 13, color: token.colorTextSecondary }}>
                {strategy.feeLabel ??
                  (chainType === 'sol'
                    ? t('send:network_fee_max')
                    : t('send:network_fee'))}
              </span>
              {strategy.selectedPreset !== 'custom' && (
                <span style={{ fontSize: 11, color: token.colorTextSecondary }}>
                  {presetEta(strategy.selectedPreset)}
                </span>
              )}
            </div>
            {strategy.feeSection ? (
              // TRON: fee token choice / self-pay instead of speed presets.
              <div style={{ fontSize: 12, textAlign: 'left' }}>
                {strategy.feeSection}
              </div>
            ) : (
              <>
                <ConfigProvider
                  theme={{
                    components: {
                      Segmented: SEGMENTED_TOKENS[isDark ? 'dark' : 'light'],
                    },
                  }}
                >
                  <Segmented
                    block
                    // The border is the boundary: `block` spreads the two options
                    // to the page edges (261px apart in the side panel), and
                    // without it they stop reading as one grouped control.
                    style={{ border: `1px solid ${SEGMENTED_BORDER_COLOR}` }}
                    value={strategy.selectedPreset}
                    onChange={(value) => strategy.selectPreset(value)}
                    options={strategy.feePresets.map((preset) => ({
                      label: presetLabel(preset.key),
                      value: preset.key,
                    }))}
                  />
                </ConfigProvider>
                {strategy.selectedPreset !== 'custom' && (
                  <div
                    style={{ fontSize: 12, marginTop: 6, textAlign: 'left' }}
                  >
                    {activePreset?.feeAmount != null ? (
                      <>
                        {/* Absolute fee (total for this tx) + its fiat + the rate. */}
                        {parseAmount(activePreset.feeAmount)?.toFixed() ??
                          '---'}{' '}
                        {strategy.feeSymbol}
                        {presetFiat(activePreset.feeAmount) ? (
                          <span style={{ color: token.colorTextSecondary }}>
                            {' '}
                            ≈ {presetFiat(activePreset.feeAmount)}
                          </span>
                        ) : null}
                        {strategy.feeRateDisplay ? (
                          <span style={{ color: token.colorTextSecondary }}>
                            {' '}
                            · {strategy.feeRateDisplay}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      // No amount yet → the absolute fee can't be computed; show the
                      // rate alone so the user still sees what they'll pay per byte.
                      <span style={{ color: token.colorTextSecondary }}>
                        {strategy.feeRateDisplay ??
                          t('send:enter_amount_for_fee')}
                      </span>
                    )}
                  </div>
                )}

                {/* Custom fee — expanded when Custom is chosen. EVM has several gas
                  fields, so it keeps a bordered box that visually groups them as
                  one Network-Fee unit; UTXO/SOL have a single field and stay
                  unboxed (lighter). Kept mounted so form values survive preset
                  switches. */}
                <div
                  style={{
                    display:
                      strategy.selectedPreset === 'custom' ? 'block' : 'none',
                    textAlign: 'left',
                    marginTop: 8,
                    marginBottom: 4,
                    ...(chainType === 'evm'
                      ? {
                          border: `1px solid ${token.colorBorderSecondary}`,
                          borderRadius: 8,
                          padding: '12px 12px 0',
                        }
                      : {}),
                  }}
                >
                  {strategy.customFeeContent}
                </div>
              </>
            )}
          </div>

          <Form.Item style={{ marginTop: 40 }}>
            <Space direction="vertical" size="middle">
              <Button
                type="primary"
                size="large"
                style={{ minWidth: 220, maxWidth: '380px' }}
                // An amount the balance cannot fund is already known here —
                // advancing to Review would only defer the failure to the
                // Send button two steps later.
                disabled={amountError}
                aria-describedby={amountError ? AMOUNT_ERROR_ID : undefined}
                onClick={handleContinue}
              >
                {t('send:continue')}
              </Button>
              <Button type="link" block size="small" onClick={strategy.cancel}>
                {t('common:cancel')}
              </Button>
            </Space>
          </Form.Item>
        </div>

        {/* ============ STEP 2 — REVIEW ============ */}
        <div style={{ display: step !== 'compose' ? 'block' : 'none' }}>
          {/* Plain-language summary card */}
          <div
            style={{
              border: `1px solid ${token.colorBorderSecondary}`,
              borderRadius: 12,
              padding: '14px 16px',
              textAlign: 'left',
              marginBottom: 16,
              background: token.colorBgContainer,
            }}
          >
            {/* Sending wallet — mirrors the compose "From" row so the user
                verifies the source as well as the destination. Truncated:
                it is the user's own wallet, the name is the key info. */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                marginBottom: 10,
              }}
            >
              <Identicon value={senderAddress} size={36} />
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 12,
                    color: token.colorTextSecondary,
                  }}
                >
                  {t('common:from')} · {senderLabel}
                </div>
                <div
                  style={{
                    fontFamily: 'var(--ssp-mono)',
                    fontSize: 13,
                    wordBreak: 'break-all',
                  }}
                >
                  {truncateAddress(senderAddress)}
                </div>
              </div>
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                marginBottom: 10,
              }}
            >
              <Identicon value={strategy.receiver.value} size={36} />
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 12,
                    color: token.colorTextSecondary,
                  }}
                >
                  {t('send:review_to')}
                  {recipientName ? ` · ${recipientName}` : ''}
                </div>
                {/* Review = where the user verifies the destination — always
                    the FULL address (anti address-poisoning invariant). */}
                <div
                  style={{
                    fontFamily: 'var(--ssp-mono)',
                    fontSize: 13,
                    wordBreak: 'break-all',
                  }}
                >
                  {strategy.receiverReview ?? strategy.receiver.value}
                </div>
                {strategy.receiver.transparentEquivalent && (
                  <div
                    data-testid="send-review-tex-transparent"
                    style={{
                      marginTop: 6,
                      fontSize: 12,
                      color: token.colorTextSecondary,
                    }}
                  >
                    {t('send:review_tex_transparent')}
                    <div
                      style={{
                        fontFamily: 'var(--ssp-mono)',
                        fontSize: 13,
                        wordBreak: 'break-all',
                        color: token.colorText,
                      }}
                    >
                      {strategy.receiver.transparentEquivalent}
                    </div>
                  </div>
                )}
              </div>
            </div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
              }}
            >
              <span style={{ fontSize: 12, color: token.colorTextSecondary }}>
                {t('send:review_amount')}
              </span>
              <span style={{ textAlign: 'right' }}>
                <strong>
                  {strategy.amount.value || '0'} {strategy.amount.suffix}
                </strong>
                {strategy.amount.fiat && (
                  <span
                    style={{
                      display: 'block',
                      fontSize: 12,
                      color: token.colorTextSecondary,
                    }}
                  >
                    ≈ {strategy.amount.fiat}
                  </span>
                )}
              </span>
            </div>
            {strategy.message?.value ? (
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  marginTop: 8,
                  gap: 12,
                }}
              >
                <span style={{ fontSize: 12, color: token.colorTextSecondary }}>
                  {t('send:message')}
                </span>
                <span
                  style={{
                    fontSize: 12,
                    textAlign: 'right',
                    wordBreak: 'break-word',
                  }}
                >
                  {strategy.message.value}
                </span>
              </div>
            ) : null}
            {strategy.reviewExtra ?? null}
          </div>

          {/* Fee + total summary */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 13,
              padding: '2px 4px',
            }}
          >
            <span style={{ color: token.colorTextSecondary }}>
              {strategy.feeLabel ??
                (chainType === 'sol'
                  ? t('send:network_fee_max')
                  : t('send:network_fee'))}
            </span>
            <span>
              {strategy.feeDisplay} {strategy.feeSymbol}
              {strategy.feeFiat ? (
                <span
                  style={{
                    color: token.colorTextSecondary,
                    marginLeft: 6,
                    fontSize: 12,
                  }}
                >
                  ≈ {strategy.feeFiat}
                </span>
              ) : null}
            </span>
          </div>
          {strategy.totalDisplay && (
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                fontSize: 13,
                fontWeight: 600,
                padding: '2px 4px',
                marginTop: 2,
              }}
            >
              <span>{t('send:total')}</span>
              <span>
                {strategy.totalDisplay} {strategy.feeSymbol}
                {strategy.totalFiat ? (
                  <span
                    style={{
                      color: token.colorTextSecondary,
                      marginLeft: 6,
                      fontSize: 12,
                      fontWeight: 400,
                    }}
                  >
                    ≈ {strategy.totalFiat}
                  </span>
                ) : null}
              </span>
            </div>
          )}

          {strategy.preflight && preflightStatus !== 'idle' && (
            <div style={{ marginTop: 16 }} aria-live="polite">
              {preflightStatus === 'checking' && showChecking && (
                <div
                  className="send-preflight-checking"
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 8,
                    padding: '12px 8px',
                  }}
                >
                  <Spin size="default" />
                  <div style={{ fontWeight: 600 }}>
                    {t('send:preflight_checking')}
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      color: token.colorTextSecondary,
                      maxWidth: 340,
                      textAlign: 'center',
                    }}
                  >
                    {t('send:preflight_checking_desc')}
                  </div>
                  <Button type="link" size="small" onClick={handleBack}>
                    {t('common:cancel')}
                  </Button>
                </div>
              )}
              {preflightStatus === 'ok' && (
                <div
                  style={{
                    fontSize: 12,
                    color: token.colorSuccess,
                    textAlign: 'center',
                  }}
                >
                  {t('send:preflight_ok')}
                </div>
              )}
              {preflightStatus === 'would_fail' && (
                <Alert
                  type="error"
                  showIcon
                  style={{ textAlign: 'left' }}
                  message={t('send:preflight_would_fail')}
                  description={
                    <>
                      <div style={{ wordBreak: 'break-word' }}>
                        {strategy.preflight.reason ||
                          t('send:preflight_would_fail_unknown')}
                      </div>
                      <div style={{ marginTop: 6 }}>
                        {t('send:preflight_would_fail_desc')}
                      </div>
                    </>
                  }
                />
              )}
              {preflightStatus === 'unavailable' && (
                <Alert
                  type="warning"
                  showIcon
                  style={{ textAlign: 'left' }}
                  message={t('send:preflight_unavailable')}
                  description={t('send:preflight_unavailable_desc')}
                  action={
                    <Button size="small" onClick={strategy.preflight.retry}>
                      {t('send:preflight_retry')}
                    </Button>
                  }
                />
              )}
            </div>
          )}

          <Form.Item style={{ marginTop: 24 }}>
            <Space direction="vertical" size="middle">
              {strategy.isRBF && (
                <div
                  style={{
                    fontSize: 12,
                    color: token.colorTextSecondary,
                  }}
                >
                  <Popover
                    content={rbfContent}
                    title={t('send:replace_by_fee_tx')}
                  >
                    <CircleHelpIcon
                      style={{ color: token.colorPrimary }}
                    />{' '}
                  </Popover>{' '}
                  {t('send:replace_by_fee_tx')}
                </div>
              )}
              <Button
                type="primary"
                size="large"
                loading={strategy.submitting}
                // Never allow sending against a fee that is still being
                // estimated ('---'/placeholder 0) — a real computed zero fee
                // sets feeReady and stays sendable.
                disabled={
                  !strategy.feeReady ||
                  (preflightStatus === 'would_fail' &&
                    !strategy.pendingApproval)
                }
                style={{
                  minWidth: 220,
                  maxWidth: '380px',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                // While a posted request is still awaiting the SSP Key, this
                // reopens it instead of submitting. Closing the approval dialog
                // does not cancel the request, so submitting again would post a
                // SECOND transaction against the same UTXOs / nonce — and simply
                // disabling the button would strand the user with no way back to
                // the request they already made.
                onClick={() => {
                  if (strategy.pendingApproval) {
                    strategy.showPendingApproval();
                    return;
                  }
                  strategy.form.submit();
                }}
              >
                {strategy.pendingApproval
                  ? t('send:view_pending_approval')
                  : strategy.submitLabel}
              </Button>
              {preflightStatus === 'would_fail' &&
                !strategy.pendingApproval &&
                strategy.preflight && (
                  <Button
                    danger
                    size="middle"
                    loading={strategy.submitting}
                    onClick={strategy.preflight.signAnyway}
                  >
                    {t('send:preflight_sign_anyway')}
                  </Button>
                )}
              <div
                style={{
                  fontSize: 12,
                  color: token.colorTextSecondary,
                  maxWidth: 360,
                }}
              >
                {t('send:tx_to_sspkey')} {t('send:double_check_tx')}
              </div>
              <Button type="default" size="middle" onClick={handleBack}>
                {t('send:back')}
              </Button>
              <Button type="link" block size="small" onClick={strategy.cancel}>
                {t('common:cancel')}
              </Button>
            </Space>
          </Form.Item>
        </div>
      </Form>

      {/* ============ STEP 3 — APPROVE (handshake modals, untouched) ==== */}
      {strategy.modals}

      <QRScanner
        open={openQrScanner}
        onClose={() => setOpenQrScanner(false)}
        onResult={(value) => {
          // Bare address or chain URI; see addressFromScannedQr (TRON keeps
          // the exact base58 case).
          const scanned = addressFromScannedQr(value, chainType);
          strategy.receiver.set(scanned);
          setOpenQrScanner(false);
        }}
      />
      <SspConnect />
      {/* In-place sending-wallet switcher: stays on /send; a wallet switch
          remounts the flow via the walletInUse key on SendFlowInner. */}
      <WalletSwitcher
        open={openWalletSwitcher}
        openAction={setOpenWalletSwitcher}
        stayOnRoute
      />
    </div>
  );
}

export default SendFlow;
