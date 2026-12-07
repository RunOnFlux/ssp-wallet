import React, { createContext, useState, useEffect } from 'react';
import { useAppSelector } from '../hooks';
import { blockchains } from '@storage/blockchains';
import { useTranslation } from 'react-i18next';
import {
  sanitizeRequest,
  type bgRequest,
  type dataBgParams,
} from '../lib/sanitizeRequest';
import { checkWkSignPolicy, isEnterpriseOrigin } from '../lib/wkMessage';
import { VAULT_ERROR_CODES } from '../lib/vaultGate';
import { isChainAvailable } from '../lib/tron';

/**
 * A request as background.js forwards it. `requestId` is minted by the
 * background per dApp request; every reply must echo it, and the background
 * resolves only the in-flight request with that id (security review WEXT-3).
 */
type IncomingBgMessage = bgRequest & { requestId?: unknown };

/** window.ssp methods that only the SSP Enterprise app may call (WEXT-7). */
const ENTERPRISE_ONLY_METHODS = new Set([
  'enterprise_vault_xpub',
  'enterprise_vault_sign_tx',
  'enterprise_vault_sign_message',
  'enterprise_flux_node_start',
  'enterprise_nonce_sync',
  'enterprise_vault_address',
]);

/**
 * VD-2: the vault descriptor + hash SSP Enterprise must send with every vault
 * request. Missing -> the app predates descriptor pinning: refuse (fail
 * closed). Kept verbatim (the dialogs verify it, SSP Key gets it unchanged).
 */
function readVaultDescriptorParams(
  params: { vaultDescriptor?: unknown; vaultDescriptorHash?: unknown } | null,
):
  | { ok: true; descriptor: Record<string, unknown>; hash: string }
  | { ok: false; reason: 'missing' | 'invalid' } {
  const descriptor = params?.vaultDescriptor;
  const hash = params?.vaultDescriptorHash;
  if (
    descriptor === undefined ||
    descriptor === null ||
    hash === undefined ||
    hash === null ||
    hash === ''
  ) {
    return { ok: false, reason: 'missing' };
  }
  if (
    typeof descriptor !== 'object' ||
    Array.isArray(descriptor) ||
    typeof hash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(hash)
  ) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, descriptor: descriptor as Record<string, unknown>, hash };
}

export interface WkSignRequesterInfo {
  // Browser-verified origin of the requesting frame, stamped by background.js
  // from the runtime `sender`. Never read from the request payload — a page can
  // put anything it likes there. 'Unknown' when it could not be derived.
  origin: string;
  // Cosmetic, supplied by the requesting page and therefore UNVERIFIABLE.
  // Must never be used to decide how much to trust a request.
  siteName?: string;
  description?: string;
  iconUrl?: string;
  // True only for in-app callers that construct this object themselves
  // (Settings, Tutorial). Requests arriving over the page bridge can never set
  // it, so it is safe to soften the "a website is requesting your signature"
  // warning on it — which is NOT safe to do on a matchable origin string.
  internal?: boolean;
  // Top-level tab origin, when the request came from an embedded frame.
  topOrigin?: string;
  isSubframe?: boolean;
}

interface SspConnectContextType {
  /** Background request id of the request currently being shown. */
  requestId: string;
  type: string;
  address: string;
  message: string;
  amount: string;
  chain: string;
  contract: string;
  authMode: number; // 1 = wallet only, 2 = wallet + key
  requesterInfo: WkSignRequesterInfo | null; // requester info for wk_sign
  orgIndex: number; // enterprise vault org index
  vaultName: string; // enterprise vault name
  orgName: string; // enterprise org name
  // enterprise vault sign tx params
  vaultIndex: number; // enterprise vault index
  recipients: string; // JSON string of recipients array
  fee: string; // transaction fee
  memo: string; // transaction memo
  rawUnsignedTx: string; // raw unsigned transaction hex
  inputDetails: string; // JSON string of input details array
  reservedNonce?: { kPublic: string; kTwoPublic: string }; // EVM wallet enterprise nonce
  reservedKeyNonce?: { kPublic: string; kTwoPublic: string }; // EVM key enterprise nonce
  keyXpub?: string; // Key's vault xpub for EVM Schnorr signing
  allSignerKeys?: string[]; // EVM M-of-N: all 2M public keys hex (canonical order)
  allSignerNonces?: Array<{ kPublic: string; kTwoPublic: string }>; // EVM M-of-N: all 2M nonces
  // ERC-20 token metadata (EVM only)
  tokenContract?: string;
  tokenSymbol?: string;
  tokenDecimals?: number;
  // Source vault address for display on Key
  sourceAddress?: string;
  // Full EVM UserOp struct (JSON string) for trustless decode
  evmUserOp?: string;
  // TRON proposal operation (JSON string {network, vault, signers, threshold,
  // op}) — the device recomputes the digest from it (contract §3, §5).
  tronOp?: string;
  // Vault signing mode (dual, key_only, wallet_only)
  signingMode?: string;
  // Server-computed advisory transaction simulation (JSON string).
  // DISPLAY-ONLY — never gates signing; the device decode stays authoritative.
  simulation?: string;
  // Enterprise proposal references — echoed through the relay action payloads
  // so the relay can register signatures server-side (durable path even when
  // this tab's response never reaches the requesting page).
  proposalRefs?: { orgId: string; vaultId: string; proposalId: string };
  // WalletConnect Phase 2 — vault message signing (personal_sign).
  signMessage?: string; // human-readable message text (display + Key)
  dappOrigin?: string; // requesting dApp name/url
  // VD: vault descriptor + hash (verified and pinned by the dialogs,
  // forwarded verbatim to SSP Key).
  vaultDescriptor?: unknown;
  vaultDescriptorHash?: string;
  // VD-5 enterprise_vault_address
  vaultTypeIndex?: number;
  vaultAddressIndex?: number;
  expectedAddress?: string;
  clearRequest?: () => void;
}

const defaultValue: SspConnectContextType = {
  requestId: '',
  type: '', // only sign_message and sspwid_sign_message and pay and wk_sign_message and enterprise_vault_xpub and enterprise_vault_sign_tx
  address: '', // address to sign with
  message: '', // message to sign
  amount: '', // amount to pay
  chain: '', // chain to sign with
  contract: '', // contract to send token from
  authMode: 2, // default to 2-of-2 for wk_sign
  requesterInfo: null, // requester info for wk_sign
  orgIndex: 0, // enterprise vault org index
  vaultName: '', // enterprise vault name
  orgName: '', // enterprise org name
  // enterprise vault sign tx defaults
  vaultIndex: 0,
  recipients: '',
  fee: '',
  memo: '',
  rawUnsignedTx: '',
  inputDetails: '',
};

export const SspConnectContext =
  createContext<SspConnectContextType>(defaultValue);

export const SspConnectProvider = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const {
    sspWalletExternalIdentity: wExternalIdentity,
    sspWalletKeyInternalIdentity: wkIdentity,
    identityChain,
  } = useAppSelector((state) => state.sspState);
  const [requestId, setRequestId] = useState('');
  const [type, setType] = useState('');
  const [address, setAddress] = useState('');
  const [message, setMessage] = useState('');
  const [amount, setAmount] = useState(''); // only for pay
  const [chain, setChain] = useState('');
  const [contract, setContract] = useState('');
  const [authMode, setAuthMode] = useState(2); // default to 2-of-2 for wk_sign
  const [requesterInfo, setRequesterInfo] =
    useState<WkSignRequesterInfo | null>(null);
  const [orgIndex, setOrgIndex] = useState(0);
  const [vaultName, setVaultName] = useState('');
  const [orgName, setOrgName] = useState('');
  const [vaultIndex, setVaultIndex] = useState(0);
  const [recipients, setRecipients] = useState('');
  const [fee, setFee] = useState('');
  const [memo, setMemo] = useState('');
  const [rawUnsignedTx, setRawUnsignedTx] = useState('');
  const [inputDetails, setInputDetails] = useState('');
  // WalletConnect Phase 2 — vault message signing (personal_sign).
  const [signMessage, setSignMessage] = useState<string | undefined>(undefined);
  const [dappOrigin, setDappOrigin] = useState<string | undefined>(undefined);
  const [reservedNonce, setReservedNonce] = useState<
    { kPublic: string; kTwoPublic: string } | undefined
  >(undefined);
  const [reservedKeyNonce, setReservedKeyNonce] = useState<
    { kPublic: string; kTwoPublic: string } | undefined
  >(undefined);
  const [keyXpub, setKeyXpub] = useState<string | undefined>(undefined);
  const [allSignerKeys, setAllSignerKeys] = useState<string[] | undefined>(
    undefined,
  );
  const [allSignerNonces, setAllSignerNonces] = useState<
    Array<{ kPublic: string; kTwoPublic: string }> | undefined
  >(undefined);
  const [tokenContract, setTokenContract] = useState<string | undefined>(
    undefined,
  );
  const [tokenSymbol, setTokenSymbol] = useState<string | undefined>(undefined);
  const [tokenDecimals, setTokenDecimals] = useState<number | undefined>(
    undefined,
  );
  const [sourceAddress, setSourceAddress] = useState<string | undefined>(
    undefined,
  );
  const [evmUserOp, setEvmUserOp] = useState<string | undefined>(undefined);
  const [tronOp, setTronOp] = useState<string | undefined>(undefined);
  // Bumped whenever the background port is re-established (see below).
  const [portGeneration, setPortGeneration] = useState(0);
  const [signingMode, setSigningMode] = useState<string | undefined>(undefined);
  const [simulation, setSimulation] = useState<string | undefined>(undefined);
  const [proposalRefs, setProposalRefs] = useState<
    { orgId: string; vaultId: string; proposalId: string } | undefined
  >(undefined);
  const [vaultDescriptor, setVaultDescriptor] = useState<unknown>(undefined);
  const [vaultDescriptorHash, setVaultDescriptorHash] = useState<
    string | undefined
  >(undefined);
  const [vaultTypeIndex, setVaultTypeIndex] = useState<number | undefined>(
    undefined,
  );
  const [vaultAddressIndex, setVaultAddressIndex] = useState<
    number | undefined
  >(undefined);
  const [expectedAddress, setExpectedAddress] = useState<string | undefined>(
    undefined,
  );
  const { t } = useTranslation(['home', 'common']);
  const browser = window.chrome || window.browser;

  // Port connection enables background.js to detect if UI (popup/sidepanel) is
  // open, so a website's request is forwarded to this window instead of
  // opening a second one.
  //
  // The port has to be re-established after every disconnect: MV3 terminates
  // the idle service worker, which drops the port while the wallet is still on
  // screen. Left dropped, background.js reads the open UI as closed and opens
  // a fresh window for the next request. `portGeneration` re-announces
  // readiness once the message listener below is registered again, so anything
  // the background buffered in the meantime is delivered here.
  useEffect(() => {
    if (!browser?.runtime?.connect) return;
    let port: chrome.runtime.Port | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let unmounted = false;
    // Backoff so an orphaned page (extension reloaded or updated underneath
    // it) does not retry against a dead runtime twice a second forever.
    let retryDelay = 500;

    const connect = () => {
      if (unmounted) return;
      try {
        port = browser.runtime.connect({ name: 'ssp-ui' });
      } catch {
        // Runtime gone — back off and try again.
        reconnectTimer = setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30000);
        return;
      }
      retryDelay = 500;
      port.onDisconnect.addListener(() => {
        port = null;
        if (unmounted) return;
        reconnectTimer = setTimeout(() => {
          connect();
          setPortGeneration((generation) => generation + 1);
        }, retryDelay);
      });
    };
    connect();

    return () => {
      unmounted = true;
      clearTimeout(reconnectTimer);
      try {
        port?.disconnect();
      } catch {
        /* Port already disconnected */
      }
    };
  }, []);

  // Validate and sanitize iconUrl - must be HTTPS
  const sanitizeIconUrl = (url: string | undefined): string | undefined => {
    if (!url) return undefined;
    try {
      const parsed = new URL(url);
      // Only allow HTTPS URLs
      if (parsed.protocol !== 'https:') {
        console.log('Icon URL must be HTTPS');
        return undefined;
      }
      // Limit URL length
      if (url.length > 500) {
        console.log('Icon URL too long');
        return undefined;
      }
      return url;
    } catch {
      console.log('Invalid icon URL');
      return undefined;
    }
  };

  /**
   * Build the requester identity shown on every approval dialog.
   *
   * The origin comes ONLY from the browser-verified value stamped by
   * background.js. Previously each call site read `params.origin` — a value the
   * requesting page supplied about itself — behind nothing but a length check,
   * so any site could present itself as any other (including as 'SSP Wallet',
   * which suppressed the website warning on the WkSign dialog).
   *
   * `internal` is deliberately never set here: it is reserved for in-app
   * callers that construct this object directly, so nothing arriving over the
   * page bridge can ever claim to be an internal request.
   */
  const buildRequesterInfo = (
    params: dataBgParams,
    fallbackOrigin?: string,
  ): WkSignRequesterInfo => {
    const verified = params.verifiedOrigin;
    const origin =
      typeof verified === 'string' && verified && verified.length <= 100
        ? verified
        : typeof fallbackOrigin === 'string' && fallbackOrigin
          ? fallbackOrigin.substring(0, 100)
          : 'Unknown';
    return {
      origin,
      siteName: params.siteName?.substring(0, 100),
      description: params.description?.substring(0, 500),
      iconUrl: sanitizeIconUrl(params.iconUrl),
      topOrigin:
        typeof params.topOrigin === 'string' && params.topOrigin
          ? params.topOrigin.substring(0, 100)
          : undefined,
      isSubframe: params.isSubframe === true,
    };
  };

  useEffect(() => {
    if (browser?.runtime?.onMessage) {
      // this will move to separate lib file
      const handler = (originalRequest: IncomingBgMessage) => {
        console.log(originalRequest);
        // sanitize request
        if (
          !originalRequest ||
          typeof originalRequest !== 'object' ||
          originalRequest.origin !== 'ssp-background'
        ) {
          console.log('Ignore Invalid Origin' + originalRequest?.origin);
          return;
        }
        const incomingRequestId =
          typeof originalRequest.requestId === 'string'
            ? originalRequest.requestId
            : '';
        // Every reply to this request — errors included — carries its id, so
        // the background can only ever resolve THIS request with it.
        const reply = (data: {
          status: string;
          result?: string;
          errorCode?: string;
        }) => {
          void browser.runtime.sendMessage({
            origin: 'ssp',
            requestId: incomingRequestId,
            data,
          });
        };
        const rejectWith = (detail: string) => {
          reply({
            status: 'ERROR',
            result: t('common:request_rejected') + ': ' + detail,
          });
        };
        const request = sanitizeRequest(originalRequest);
        if (!request) {
          rejectWith(t('home:sspConnect.invalid_request'));
          return;
        }
        // The browser-verified origin of the requesting frame (stamped by
        // background.js from the runtime `sender`).
        const verifiedOrigin =
          typeof request.data.params?.verifiedOrigin === 'string'
            ? request.data.params.verifiedOrigin
            : null;
        // enterprise_* methods: SSP Enterprise only (WEXT-7).
        if (
          ENTERPRISE_ONLY_METHODS.has(request.data.method) &&
          !isEnterpriseOrigin(verifiedOrigin)
        ) {
          console.log('Enterprise method from non-enterprise origin');
          rejectWith(t('home:sspConnect.enterprise_origin_only'));
          return;
        }
        // wk_sign_message: classify the message and bind SSP-internal
        // challenges to the requesting origin BEFORE anything is shown
        // (H-6 / WEXT-1). The dialog re-checks at sign time.
        if (request.data.method === 'wk_sign_message') {
          const policy = checkWkSignPolicy(
            request.data.params?.message,
            verifiedOrigin,
          );
          if (!policy.allowed) {
            console.log('wk_sign_message refused:', policy.reason);
            rejectWith(t('home:sspConnect.wk_message_refused'));
            return;
          }
        }
        setRequestId(incomingRequestId);
        const params = request.data.params ?? ({} as dataBgParams);
        // VD-2: every vault request carries the vault descriptor + hash. An
        // app without them predates descriptor pinning — refuse (fail closed).
        const acceptVaultDescriptor = (): boolean => {
          const vd = readVaultDescriptorParams(params);
          if (!vd.ok) {
            console.log('Vault request without a valid vault descriptor');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                (vd.reason === 'missing'
                  ? t('home:vaultDescriptor.err_missing')
                  : t('home:vaultDescriptor.err_invalid')),
              errorCode:
                vd.reason === 'missing'
                  ? VAULT_ERROR_CODES.missing
                  : VAULT_ERROR_CODES.invalid,
            });
            return false;
          }
          setVaultDescriptor(vd.descriptor);
          setVaultDescriptorHash(vd.hash);
          return true;
        };

        if (
          request.data.method === 'sign_message' ||
          request.data.method === 'sspwid_sign_message' ||
          request.data.method === 'wk_sign_message'
        ) {
          // TRON message signing is out of scope (contract §7): the vault is
          // a contract (TRC-1271 comes later) and SignMessage is utxolib/WIF.
          if (
            request.data.params.chain &&
            blockchains[request.data.params.chain]?.chainType === 'tron'
          ) {
            rejectWith(t('home:sspConnect.tron_message_unsupported'));
            return;
          }
          if (
            blockchains[request.data.params.chain] ||
            !request.data.params.chain
          ) {
            setChain(request.data.params.chain || identityChain);
            // default to sspwid
            setType(request.data.method);
            setAddress(request.data.params.address || wExternalIdentity); // this can be undefined if its a request before we have identity
            setMessage(request.data.params.message || '');
            // Every signing dialog names the browser-verified requester (H-9).
            setRequesterInfo(buildRequesterInfo(params));
            if (request.data.method === 'wk_sign_message') {
              setAuthMode(request.data.params.authMode ?? 2);
            }
          } else {
            console.log('Invalid chain' + request.data.params.chain);
            reply({
              status: 'ERROR',
              result: 'REQUEST REJECTED: Invalid chain',
            });
          }
        } else if (request.data.method === 'pay') {
          // A chain that is not available yet (a TRON network whose vaults
          // are not live) can never be paid from: refuse the request here
          // instead of opening a payment the wallet cannot make.
          if (
            typeof request.data.params.chain === 'string' &&
            blockchains[request.data.params.chain] &&
            !isChainAvailable(request.data.params.chain)
          ) {
            rejectWith(t('home:sspConnect.chain_not_live'));
            return;
          }
          // A TRON vault Op carries no memo, so a payment message could not
          // be attached. Reject instead of silently dropping it — a merchant
          // may rely on the message to match the payment.
          if (
            request.data.params.chain &&
            blockchains[request.data.params.chain]?.chainType === 'tron' &&
            typeof request.data.params.message === 'string' &&
            request.data.params.message.trim() !== ''
          ) {
            rejectWith(t('home:sspConnect.tron_pay_message_unsupported'));
            return;
          }
          if (blockchains[request.data.params.chain]) {
            // if the chain has tokens, set the contract
            if (blockchains[request.data.params.chain].tokens) {
              if (request.data.params.contract) {
                // find if the contract is in the tokens array
                const token = blockchains[
                  request.data.params.chain
                ].tokens.find(
                  (t) => t.contract === request.data.params.contract,
                );
                if (!token) {
                  console.log(
                    'Invalid contract' + request.data.params.contract,
                  );
                  reply({
                    status: 'ERROR',
                    result:
                      t('common:request_rejected') +
                      ': ' +
                      t('home:sspConnect.unsupported_contract'),
                  });
                  return;
                }
              }
            }
            setChain(request.data.params.chain || identityChain);
            setRequesterInfo(buildRequesterInfo(params));
            // default to btc
            setAmount(request.data.params.amount || '');
            setType(request.data.method);
            setAddress(request.data.params.address || '');
            setMessage(request.data.params.message || '');
            // if the chain has tokens, set the contract
            if (blockchains[request.data.params.chain].tokens) {
              setContract(request.data.params.contract || ''); // determine what token to send
            }
          } else {
            console.log('Invalid chain' + request.data.params.chain);
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_chain'),
            });
          }
        } else if (
          request.data.method === 'chains_info' ||
          request.data.method === 'user_chains_info' ||
          request.data.method === 'user_chains_addresses_all'
        ) {
          console.log(request.data.method);
          // show dialog asking for approval to get information about all integarted chains in ssp
          setRequesterInfo(buildRequesterInfo(params));
          setType(request.data.method);
        } else if (request.data.method === 'chain_tokens') {
          console.log(request.data.method);
          // show dialog asking for approval to get information about all tokens for a given chain
          setRequesterInfo(buildRequesterInfo(params));
          setType(request.data.method);
          setChain(request.data.params.chain || '');
        } else if (request.data.method === 'user_addresses') {
          console.log(request.data.method);
          // show dialog asking for approval to get the list of addresses for a given chain
          setRequesterInfo(buildRequesterInfo(params));
          setType(request.data.method);
          setChain(request.data.params.chain || '');
        } else if (request.data.method === 'enterprise_vault_xpub') {
          // Wallet must be synced with Key before enterprise vault operations
          if (!wkIdentity) {
            console.log('Wallet not synced with Key for enterprise_vault_xpub');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:enterpriseVaultXpub.err_not_synced'),
            });
            return;
          }

          // Validate required params for enterprise vault xpub
          const vaultChain = request.data.params.chain;
          const vaultOrgIndex = request.data.params.orgIndex;
          const vaultIndexParam = request.data.params.vaultIndex;
          const vaultNameParam = request.data.params.vaultName;
          const orgNameParam = request.data.params.orgName;

          if (!vaultChain || !blockchains[vaultChain]) {
            console.log('Invalid chain for enterprise_vault_xpub');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_chain'),
            });
            return;
          }
          if (
            typeof vaultOrgIndex !== 'number' ||
            !Number.isInteger(vaultOrgIndex) ||
            vaultOrgIndex < 100 ||
            vaultOrgIndex > 99999
          ) {
            console.log('Invalid orgIndex for enterprise_vault_xpub');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_request'),
            });
            return;
          }
          if (
            typeof vaultIndexParam !== 'number' ||
            !Number.isInteger(vaultIndexParam) ||
            vaultIndexParam < 0
          ) {
            console.log('Invalid vaultIndex for enterprise_vault_xpub');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_request'),
            });
            return;
          }
          if (
            typeof vaultNameParam !== 'string' ||
            !vaultNameParam ||
            vaultNameParam.length > 100
          ) {
            console.log('Invalid vaultName for enterprise_vault_xpub');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_request'),
            });
            return;
          }
          if (
            typeof orgNameParam !== 'string' ||
            !orgNameParam ||
            orgNameParam.length > 100
          ) {
            console.log('Invalid orgName for enterprise_vault_xpub');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_request'),
            });
            return;
          }

          // Solana xpub generation uses vault.vaultIndex as the HD typeIndex
          // slot (mirrors EVM/UTXO per-vault key separation). EVM/UTXO xpubs
          // ignore it (BIP32 xpubs are scoped to (chain, orgIndex)). The
          // value was validated above as a non-negative integer.
          setChain(vaultChain);
          setOrgIndex(vaultOrgIndex);
          setVaultIndex(vaultIndexParam);
          setVaultName(vaultNameParam);
          setOrgName(orgNameParam);
          setType('enterprise_vault_xpub');

          setRequesterInfo(buildRequesterInfo(request.data.params));
        } else if (request.data.method === 'enterprise_vault_sign_tx') {
          // Wallet must be synced with Key before enterprise vault operations
          if (!wkIdentity) {
            console.log(
              'Wallet not synced with Key for enterprise_vault_sign_tx',
            );
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:enterpriseVaultXpub.err_not_synced'),
            });
            return;
          }

          // Validate required params for enterprise vault sign tx
          const signChain = request.data.params.chain;
          const signOrgIndex = request.data.params.orgIndex;
          const signVaultIndex = request.data.params.vaultIndex;
          const signRecipients = request.data.params.recipients;
          const signFee = request.data.params.fee;
          const signMemo = request.data.params.memo;
          const signRawUnsignedTx = request.data.params.rawUnsignedTx;
          const signInputDetails = request.data.params.inputDetails;
          const signVaultName = request.data.params.vaultName;
          const signOrgName = request.data.params.orgName;

          if (!signChain || !blockchains[signChain]) {
            console.log('Invalid chain for enterprise_vault_sign_tx');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_chain'),
            });
            return;
          }
          if (
            typeof signOrgIndex !== 'number' ||
            !Number.isInteger(signOrgIndex) ||
            signOrgIndex < 100 ||
            signOrgIndex > 99999
          ) {
            console.log('Invalid orgIndex for enterprise_vault_sign_tx');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_request'),
            });
            return;
          }
          if (
            typeof signVaultIndex !== 'number' ||
            !Number.isInteger(signVaultIndex) ||
            signVaultIndex < 0 ||
            signVaultIndex > 99
          ) {
            console.log('Invalid vaultIndex for enterprise_vault_sign_tx');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_request'),
            });
            return;
          }
          if (typeof signRecipients !== 'string' || !signRecipients) {
            console.log('Invalid recipients for enterprise_vault_sign_tx');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_request'),
            });
            return;
          }
          if (typeof signFee !== 'string' || !signFee) {
            console.log('Invalid fee for enterprise_vault_sign_tx');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_request'),
            });
            return;
          }
          if (typeof signRawUnsignedTx !== 'string' || !signRawUnsignedTx) {
            console.log('Invalid rawUnsignedTx for enterprise_vault_sign_tx');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_request'),
            });
            return;
          }
          if (typeof signInputDetails !== 'string' || !signInputDetails) {
            console.log('Invalid inputDetails for enterprise_vault_sign_tx');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:sspConnect.invalid_request'),
            });
            return;
          }
          if (!acceptVaultDescriptor()) return;

          setChain(signChain);
          setOrgIndex(signOrgIndex);
          setVaultIndex(signVaultIndex);
          setRecipients(signRecipients);
          setFee(signFee);
          setMemo(signMemo || '');
          setRawUnsignedTx(signRawUnsignedTx);
          setInputDetails(signInputDetails);
          setVaultName(typeof signVaultName === 'string' ? signVaultName : '');
          setOrgName(typeof signOrgName === 'string' ? signOrgName : '');
          // A transaction request is never a message signature: never inherit
          // a previous enterprise_vault_sign_message's text (the sign screen
          // would show that message instead of the transaction).
          setSignMessage(undefined);
          setDappOrigin(undefined);
          // EVM enterprise nonce (optional)
          const signReservedNonce = request.data.params.reservedNonce;
          if (
            signReservedNonce &&
            typeof signReservedNonce === 'object' &&
            typeof signReservedNonce.kPublic === 'string' &&
            typeof signReservedNonce.kTwoPublic === 'string'
          ) {
            setReservedNonce(signReservedNonce);
          } else {
            setReservedNonce(undefined);
          }
          // EVM enterprise key nonce (optional — forwarded to Key for signing)
          const signReservedKeyNonce = request.data.params.reservedKeyNonce;
          if (
            signReservedKeyNonce &&
            typeof signReservedKeyNonce === 'object' &&
            typeof signReservedKeyNonce.kPublic === 'string' &&
            typeof signReservedKeyNonce.kTwoPublic === 'string'
          ) {
            setReservedKeyNonce(signReservedKeyNonce);
          } else {
            setReservedKeyNonce(undefined);
          }
          // Key's vault xpub (optional — for EVM Schnorr pubkey derivation)
          const signKeyXpub = request.data.params.keyXpub;
          setKeyXpub(
            typeof signKeyXpub === 'string' && signKeyXpub
              ? signKeyXpub
              : undefined,
          );
          // EVM M-of-N: all signer keys and nonces (optional JSON strings)
          const signAllSignerKeys = request.data.params.allSignerKeys;
          if (typeof signAllSignerKeys === 'string' && signAllSignerKeys) {
            try {
              const parsed = JSON.parse(signAllSignerKeys) as unknown;
              if (
                Array.isArray(parsed) &&
                parsed.every((k) => typeof k === 'string')
              ) {
                setAllSignerKeys(parsed);
              } else {
                setAllSignerKeys(undefined);
              }
            } catch {
              setAllSignerKeys(undefined);
            }
          } else {
            setAllSignerKeys(undefined);
          }
          const signAllSignerNonces = request.data.params.allSignerNonces;
          if (typeof signAllSignerNonces === 'string' && signAllSignerNonces) {
            try {
              const parsed = JSON.parse(signAllSignerNonces) as unknown;
              if (
                Array.isArray(parsed) &&
                parsed.every(
                  (n) =>
                    typeof n === 'object' &&
                    n !== null &&
                    typeof (n as Record<string, unknown>).kPublic ===
                      'string' &&
                    typeof (n as Record<string, unknown>).kTwoPublic ===
                      'string',
                )
              ) {
                setAllSignerNonces(
                  parsed as Array<{ kPublic: string; kTwoPublic: string }>,
                );
              } else {
                setAllSignerNonces(undefined);
              }
            } catch {
              setAllSignerNonces(undefined);
            }
          } else {
            setAllSignerNonces(undefined);
          }
          // ERC-20 token metadata (optional)
          const signTokenContract = request.data.params.tokenContract;
          setTokenContract(
            typeof signTokenContract === 'string' && signTokenContract
              ? signTokenContract
              : undefined,
          );
          const signTokenSymbol = request.data.params.tokenSymbol;
          setTokenSymbol(
            typeof signTokenSymbol === 'string' && signTokenSymbol
              ? signTokenSymbol
              : undefined,
          );
          const signTokenDecimals = request.data.params.tokenDecimals;
          setTokenDecimals(
            typeof signTokenDecimals === 'number' &&
              Number.isInteger(signTokenDecimals) &&
              signTokenDecimals >= 0
              ? signTokenDecimals
              : undefined,
          );
          // Source vault address (optional — for display on Key)
          const signSourceAddress = request.data.params.sourceAddress;
          setSourceAddress(
            typeof signSourceAddress === 'string' && signSourceAddress
              ? signSourceAddress
              : undefined,
          );
          // Full EVM UserOp struct (optional JSON string — for trustless decode)
          const signEvmUserOp = request.data.params.evmUserOp;
          setEvmUserOp(
            typeof signEvmUserOp === 'string' && signEvmUserOp
              ? signEvmUserOp
              : undefined,
          );
          // TRON operation (optional JSON string — the sign screen re-derives
          // the vault and recomputes the digest from it; never trusted as-is)
          const signTronOp = request.data.params.tronOp;
          setTronOp(
            typeof signTronOp === 'string' && signTronOp
              ? signTronOp
              : undefined,
          );

          // Vault signing mode (optional — dual, key_only, wallet_only)
          const signSigningMode = request.data.params.signingMode;
          setSigningMode(
            typeof signSigningMode === 'string' && signSigningMode
              ? signSigningMode
              : undefined,
          );

          // Server-computed advisory simulation (optional JSON string).
          // DISPLAY-ONLY — passed straight through to the sign screen, which
          // parses it defensively. Never gates signing.
          const signSimulation = request.data.params.simulation;
          setSimulation(
            typeof signSimulation === 'string' && signSimulation
              ? signSimulation
              : undefined,
          );

          // Proposal references (optional) — echoed into the relay action
          // payload so the relay can register the signature server-side even
          // when this tab's response never reaches the requesting page.
          const signOrgId = request.data.params.orgId;
          const signVaultId = request.data.params.vaultId;
          const signProposalId = request.data.params.proposalId;
          const isObjectIdHex = (v: unknown): v is string =>
            typeof v === 'string' && /^[0-9a-fA-F]{24}$/.test(v);
          setProposalRefs(
            isObjectIdHex(signOrgId) &&
              isObjectIdHex(signVaultId) &&
              isObjectIdHex(signProposalId)
              ? {
                  orgId: signOrgId,
                  vaultId: signVaultId,
                  proposalId: signProposalId,
                }
              : undefined,
          );

          setType('enterprise_vault_sign_tx');

          setRequesterInfo(buildRequesterInfo(request.data.params));
        } else if (request.data.method === 'enterprise_vault_sign_message') {
          // WalletConnect Phase 2 — vault MESSAGE signing (personal_sign). Reuses
          // the enterprise-vault-sign-tx modal/flow: the digest is signed exactly
          // like a UserOp hash, but the UI shows the message and there is no tx.
          if (!wkIdentity) {
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:enterpriseVaultXpub.err_not_synced'),
            });
            return;
          }
          const p = request.data.params;
          const mChain = p.chain;
          const mOrgIndex = p.orgIndex;
          const mVaultIndex = p.vaultIndex;
          const mDigest = p.digest;
          const mMessage = p.message;
          const mDappOrigin = p.dappOrigin;
          const tr = t as unknown as (key: string) => string;
          const invalid = (key: string) => {
            reply({
              status: 'ERROR',
              result: t('common:request_rejected') + ': ' + tr(key),
            });
          };
          if (
            !mChain ||
            !blockchains[mChain] ||
            blockchains[mChain].chainType !== 'evm'
          ) {
            invalid('home:sspConnect.invalid_chain');
            return;
          }
          if (
            typeof mOrgIndex !== 'number' ||
            !Number.isInteger(mOrgIndex) ||
            mOrgIndex < 100 ||
            mOrgIndex > 99999
          ) {
            invalid('home:sspConnect.invalid_request');
            return;
          }
          if (
            typeof mVaultIndex !== 'number' ||
            !Number.isInteger(mVaultIndex) ||
            mVaultIndex < 0
          ) {
            invalid('home:sspConnect.invalid_request');
            return;
          }
          if (
            typeof mDigest !== 'string' ||
            !/^0x[0-9a-fA-F]{64}$/.test(mDigest)
          ) {
            invalid('home:sspConnect.invalid_request');
            return;
          }
          if (typeof mMessage !== 'string' || !mMessage) {
            invalid('home:sspConnect.invalid_request');
            return;
          }
          if (!acceptVaultDescriptor()) return;
          const mAddrIdx =
            typeof p.addressIndex === 'number' &&
            Number.isInteger(p.addressIndex) &&
            p.addressIndex >= 0
              ? p.addressIndex
              : 0;

          setChain(mChain);
          setOrgIndex(mOrgIndex);
          setVaultIndex(mVaultIndex);
          setRecipients('[]');
          setFee('0');
          setMemo('');
          setRawUnsignedTx(mDigest);
          setInputDetails(
            JSON.stringify([{ index: 0, addressIndex: mAddrIdx, amount: '0' }]),
          );
          setSignMessage(mMessage);
          setDappOrigin(
            typeof mDappOrigin === 'string' && mDappOrigin
              ? mDappOrigin
              : undefined,
          );
          setVaultName(typeof p.vaultName === 'string' ? p.vaultName : '');
          setOrgName(typeof p.orgName === 'string' ? p.orgName : '');
          const rN = p.reservedNonce;
          setReservedNonce(
            rN &&
              typeof rN === 'object' &&
              typeof rN.kPublic === 'string' &&
              typeof rN.kTwoPublic === 'string'
              ? rN
              : undefined,
          );
          const rKN = p.reservedKeyNonce;
          setReservedKeyNonce(
            rKN &&
              typeof rKN === 'object' &&
              typeof rKN.kPublic === 'string' &&
              typeof rKN.kTwoPublic === 'string'
              ? rKN
              : undefined,
          );
          setKeyXpub(undefined);
          const aK = p.allSignerKeys;
          if (typeof aK === 'string' && aK) {
            try {
              const parsed = JSON.parse(aK) as string[];
              setAllSignerKeys(
                Array.isArray(parsed) &&
                  parsed.every((k) => typeof k === 'string')
                  ? parsed
                  : undefined,
              );
            } catch {
              setAllSignerKeys(undefined);
            }
          } else {
            setAllSignerKeys(undefined);
          }
          const aN = p.allSignerNonces;
          if (typeof aN === 'string' && aN) {
            try {
              const parsed = JSON.parse(aN) as unknown;
              const valid =
                Array.isArray(parsed) &&
                parsed.every(
                  (n) =>
                    typeof n === 'object' &&
                    n !== null &&
                    typeof (n as Record<string, unknown>).kPublic ===
                      'string' &&
                    typeof (n as Record<string, unknown>).kTwoPublic ===
                      'string',
                );
              setAllSignerNonces(
                valid
                  ? (parsed as Array<{ kPublic: string; kTwoPublic: string }>)
                  : undefined,
              );
            } catch {
              setAllSignerNonces(undefined);
            }
          } else {
            setAllSignerNonces(undefined);
          }
          setTokenContract(undefined);
          setTokenSymbol(undefined);
          setTokenDecimals(undefined);
          setSourceAddress(undefined);
          setEvmUserOp(undefined);
          setTronOp(undefined);
          setSimulation(undefined);
          setSigningMode(
            typeof p.signingMode === 'string' && p.signingMode
              ? p.signingMode
              : undefined,
          );
          setType('enterprise_vault_sign_tx');
          // mDappOrigin is the WalletConnect peer's self-declared URL, so it is
          // only a fallback label when no verified frame origin exists.
          setRequesterInfo(
            buildRequesterInfo(
              p,
              typeof mDappOrigin === 'string' ? mDappOrigin : undefined,
            ),
          );
        } else if (request.data.method === 'enterprise_flux_node_start') {
          // Wallet must be synced with Key before enterprise operations
          if (!wkIdentity) {
            console.log(
              'Wallet not synced with Key for enterprise_flux_node_start',
            );
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:enterpriseVaultXpub.err_not_synced'),
            });
            return;
          }

          // Validate required params for enterprise flux node start
          const fnChain = request.data.params.chain;
          const fnOrgIndex = request.data.params.orgIndex;
          const fnVaultIndex = request.data.params.vaultIndex;
          const fnAddressIndex = request.data.params.addressIndex;
          const fnCollateralTxid = request.data.params.collateralTxid;
          const fnIdentityPubKey = request.data.params.identityPubKey;
          const fnRedeemScript = request.data.params.redeemScript;
          const fnSigningDevice = request.data.params.signingDevice;
          const fnNodeName = request.data.params.nodeName;

          if (
            !fnChain ||
            !blockchains[fnChain] ||
            (fnChain !== 'flux' && fnChain !== 'fluxTestnet')
          ) {
            console.log('Invalid chain for enterprise_flux_node_start');
            reply({
              status: 'ERROR',
              result: 'Invalid chain — must be flux or fluxTestnet',
            });
            return;
          }

          if (
            typeof fnOrgIndex !== 'number' ||
            fnOrgIndex < 100 ||
            fnOrgIndex > 99999
          ) {
            console.log('Invalid orgIndex for enterprise_flux_node_start');
            reply({
              status: 'ERROR',
              result: 'Invalid orgIndex',
            });
            return;
          }

          if (
            typeof fnVaultIndex !== 'number' ||
            fnVaultIndex < 0 ||
            fnVaultIndex > 9999
          ) {
            console.log('Invalid vaultIndex for enterprise_flux_node_start');
            reply({
              status: 'ERROR',
              result: 'Invalid vaultIndex',
            });
            return;
          }

          if (typeof fnAddressIndex !== 'number' || fnAddressIndex < 0) {
            reply({ status: 'ERROR', result: 'Invalid addressIndex' });
            return;
          }

          if (
            typeof fnCollateralTxid !== 'string' ||
            fnCollateralTxid.length !== 64
          ) {
            reply({ status: 'ERROR', result: 'Invalid collateral txid' });
            return;
          }

          if (
            typeof fnIdentityPubKey !== 'string' ||
            fnIdentityPubKey.length !== 66
          ) {
            reply({ status: 'ERROR', result: 'Invalid identity public key' });
            return;
          }

          if (typeof fnRedeemScript !== 'string' || !fnRedeemScript) {
            reply({ status: 'ERROR', result: 'Missing redeemScript' });
            return;
          }

          if (fnSigningDevice !== 'wallet' && fnSigningDevice !== 'key') {
            reply({ status: 'ERROR', result: 'Invalid signingDevice' });
            return;
          }
          if (!acceptVaultDescriptor()) return;

          // Store all params in context
          setOrgIndex(fnOrgIndex);
          setVaultIndex(fnVaultIndex);
          setChain(fnChain);
          setMessage(fnIdentityPubKey); // identity pub key via message field
          setAddress(fnCollateralTxid); // collateral txid via address field
          setAmount(String(request.data.params.collateralVout ?? 0)); // collateral vout via amount field
          setContract(fnRedeemScript); // redeemScript via contract field
          setVaultName(typeof fnNodeName === 'string' ? fnNodeName : '');
          setOrgName(
            typeof request.data.params.collateralAmount === 'string'
              ? request.data.params.collateralAmount
              : '',
          ); // collateral amount via orgName
          setMemo(fnSigningDevice); // signing device via memo field
          setFee(String(fnAddressIndex)); // addressIndex via fee field
          setRecipients(JSON.stringify(request.data.params.delegates || [])); // delegates via recipients
          setSourceAddress(
            typeof request.data.params.collateralAddress === 'string'
              ? request.data.params.collateralAddress
              : undefined,
          ); // collateral (vault) address
          setType('enterprise_flux_node_start');

          setRequesterInfo(buildRequesterInfo(request.data.params));
        } else if (request.data.method === 'enterprise_vault_address') {
          // VD-5 (H-17): show a vault address derived on this device from the
          // verified, pinned signer set. Origin already restricted to
          // ENTERPRISE_ORIGINS above (ENTERPRISE_ONLY_METHODS).
          if (!wkIdentity) {
            rejectWith(t('home:enterpriseVaultXpub.err_not_synced'));
            return;
          }
          const vaTypeIndex = params.typeIndex;
          const vaAddressIndex = params.addressIndex;
          const vaExpected = params.expectedAddress;
          if (
            vaTypeIndex !== undefined &&
            (typeof vaTypeIndex !== 'number' ||
              !Number.isInteger(vaTypeIndex) ||
              vaTypeIndex < 0 ||
              vaTypeIndex >= 2 ** 31)
          ) {
            rejectWith(t('home:sspConnect.invalid_request'));
            return;
          }
          if (
            typeof vaAddressIndex !== 'number' ||
            !Number.isInteger(vaAddressIndex) ||
            vaAddressIndex < 0 ||
            vaAddressIndex >= 2 ** 31
          ) {
            rejectWith(t('home:sspConnect.invalid_request'));
            return;
          }
          if (
            typeof vaExpected !== 'string' ||
            !vaExpected ||
            vaExpected.length > 200
          ) {
            rejectWith(t('home:sspConnect.invalid_request'));
            return;
          }
          if (!acceptVaultDescriptor()) return;
          setVaultTypeIndex(vaTypeIndex);
          setVaultAddressIndex(vaAddressIndex);
          setExpectedAddress(vaExpected);
          setVaultName(
            typeof params.vaultName === 'string'
              ? params.vaultName.substring(0, 100)
              : '',
          );
          setOrgName(
            typeof params.orgName === 'string'
              ? params.orgName.substring(0, 100)
              : '',
          );
          setType('enterprise_vault_address');
          setRequesterInfo(buildRequesterInfo(params));
        } else if (request.data.method === 'flux_node_start') {
          // Consumer variant of enterprise_flux_node_start: signs the node
          // start with the collateral key of a regular wallet address
          // (account 0'). The wallet locates the collateral address among its
          // own synced wallets, so no derivation indices or redeemScript are
          // accepted from the page.
          const cnChain = request.data.params.chain;
          const cnCollateralAddress = request.data.params.collateralAddress;
          const cnCollateralTxid = request.data.params.collateralTxid;
          const cnCollateralVout = request.data.params.collateralVout;
          const cnIdentityPubKey = request.data.params.identityPubKey;
          const cnDelegates = request.data.params.delegates;
          const cnNodeName = request.data.params.nodeName;

          if (
            !cnChain ||
            !blockchains[cnChain] ||
            (cnChain !== 'flux' && cnChain !== 'fluxTestnet')
          ) {
            reply({
              status: 'ERROR',
              result: 'Invalid chain — must be flux or fluxTestnet',
            });
            return;
          }

          if (
            typeof cnCollateralAddress !== 'string' ||
            cnCollateralAddress.length < 20 ||
            cnCollateralAddress.length > 100
          ) {
            reply({ status: 'ERROR', result: 'Invalid collateral address' });
            return;
          }

          if (
            typeof cnCollateralTxid !== 'string' ||
            !/^[0-9a-fA-F]{64}$/.test(cnCollateralTxid)
          ) {
            reply({ status: 'ERROR', result: 'Invalid collateral txid' });
            return;
          }

          if (typeof cnCollateralVout !== 'number') {
            reply({ status: 'ERROR', result: 'Invalid collateral vout' });
            return;
          }

          if (
            typeof cnIdentityPubKey !== 'string' ||
            !/^0[23][0-9a-fA-F]{64}$/.test(cnIdentityPubKey)
          ) {
            reply({ status: 'ERROR', result: 'Invalid identity public key' });
            return;
          }

          if (cnDelegates !== undefined) {
            if (
              !Array.isArray(cnDelegates) ||
              cnDelegates.length > 25 ||
              cnDelegates.some(
                (d) =>
                  typeof d !== 'string' || !/^0[23][0-9a-fA-F]{64}$/.test(d),
              )
            ) {
              reply({ status: 'ERROR', result: 'Invalid delegates' });
              return;
            }
          }

          if (cnNodeName !== undefined && typeof cnNodeName !== 'string') {
            reply({ status: 'ERROR', result: 'Invalid node name' });
            return;
          }

          setChain(cnChain);
          setMessage(cnIdentityPubKey); // identity pub key via message field
          setAddress(cnCollateralTxid); // collateral txid via address field
          setAmount(String(cnCollateralVout)); // collateral vout via amount field
          setSourceAddress(cnCollateralAddress); // collateral address
          setVaultName(typeof cnNodeName === 'string' ? cnNodeName : '');
          setOrgName(
            typeof request.data.params.collateralAmount === 'string'
              ? request.data.params.collateralAmount
              : '',
          ); // collateral amount via orgName
          setRecipients(JSON.stringify(cnDelegates || [])); // delegates via recipients
          setType('flux_node_start');

          setRequesterInfo(buildRequesterInfo(request.data.params));
        } else if (request.data.method === 'enterprise_nonce_sync') {
          // Wallet must be synced with Key before enterprise operations
          if (!wkIdentity) {
            console.log('Wallet not synced with Key for enterprise_nonce_sync');
            reply({
              status: 'ERROR',
              result:
                t('common:request_rejected') +
                ': ' +
                t('home:enterpriseVaultXpub.err_not_synced'),
            });
            return;
          }

          // Interactive: show a dialog for nonce sync confirmation
          setType('enterprise_nonce_sync');
          setRequesterInfo(buildRequesterInfo(request.data.params));
        } else {
          console.log('Invalid method' + request.data.method);
          reply({
            status: 'ERROR',
            result:
              t('common:request_rejected') +
              ': ' +
              t('home:sspConnect.invalid_method'),
          });
        }
      };
      browser.runtime.onMessage.addListener(handler);
      // Signal background that the listener is ready to receive messages
      // Wait for both identities to be available before signaling ready
      if (wExternalIdentity && wkIdentity) {
        void browser.runtime.sendMessage({ origin: 'ssp-ui-ready' });
      }
      return () => {
        browser.runtime.onMessage.removeListener(handler);
      };
    }
  }, [wExternalIdentity, wkIdentity, portGeneration]);

  const clearRequest = () => {
    setRequestId('');
    setType('');
    setAddress('');
    setMessage('');
    setAmount('');
    setChain('');
    setContract('');
    setAuthMode(2);
    setRequesterInfo(null);
    setOrgIndex(0);
    setVaultName('');
    setOrgName('');
    setVaultIndex(0);
    setRecipients('');
    setFee('');
    setMemo('');
    setRawUnsignedTx('');
    setInputDetails('');
    setSignMessage(undefined);
    setDappOrigin(undefined);
    setReservedNonce(undefined);
    setReservedKeyNonce(undefined);
    setKeyXpub(undefined);
    setAllSignerKeys(undefined);
    setAllSignerNonces(undefined);
    setTokenContract(undefined);
    setTokenSymbol(undefined);
    setTokenDecimals(undefined);
    setSourceAddress(undefined);
    setEvmUserOp(undefined);
    setTronOp(undefined);
    setSigningMode(undefined);
    setSimulation(undefined);
    setProposalRefs(undefined);
    setVaultDescriptor(undefined);
    setVaultDescriptorHash(undefined);
    setVaultTypeIndex(undefined);
    setVaultAddressIndex(undefined);
    setExpectedAddress(undefined);
  };

  return (
    <SspConnectContext.Provider
      value={{
        requestId,
        type,
        address,
        chain,
        message,
        amount,
        contract,
        authMode,
        requesterInfo,
        orgIndex,
        vaultName,
        orgName,
        vaultIndex,
        recipients,
        fee,
        memo,
        rawUnsignedTx,
        inputDetails,
        reservedNonce,
        reservedKeyNonce,
        keyXpub,
        allSignerKeys,
        allSignerNonces,
        tokenContract,
        tokenSymbol,
        tokenDecimals,
        sourceAddress,
        evmUserOp,
        tronOp,
        signingMode,
        simulation,
        proposalRefs,
        signMessage,
        dappOrigin,
        vaultDescriptor,
        vaultDescriptorHash,
        vaultTypeIndex,
        vaultAddressIndex,
        expectedAddress,
        clearRequest,
      }}
    >
      {children}
    </SspConnectContext.Provider>
  );
};
