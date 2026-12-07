import axios from 'axios';
import BigNumber from 'bignumber.js';
import utxolib from '@runonflux/utxo-lib';
import { decodeFunctionData, erc20Abi } from 'viem';
import * as abi from '@runonflux/aa-schnorr-multisig-sdk/dist/abi';
import { toCashAddress } from 'bchaddrjs';
import {
  transacitonsInsight,
  transactionInsight,
  transacitonsBlockbook,
  transactionBlockbook,
  transaction,
  csvTransaction,
  cryptos,
  txIdentifier,
  etherscan_call_internal_txs,
  etherscan_call_external_txs,
  etherscan_call_token_txs,
  etherscan_internal_tx,
  etherscan_external_tx,
  etherscan_token_tx,
} from '../types';

import { backends } from '@storage/backends';
import { blockchains, Token } from '@storage/blockchains';
import {
  calldataSelector,
  checkEvmCallSafety,
  decodeAccountCallData,
  decodeErc20Transfer,
  isEmptyCalldata,
  riskySelectorName,
  type EvmInnerCall,
} from './evmCallSafety';
import {
  describeTronPayloadForApproval,
  fetchAllTronTransactions,
  fetchTronTransactions,
  verifyTronEnterpriseProposal,
  tronEnterpriseFeeCeilings,
} from './tron';

export function getLibId(chain: keyof cryptos): string {
  return blockchains[chain].libid;
}

function decodeMessage(asm: string) {
  const parts = asm.split('OP_RETURN ', 2);
  let message = '';
  if (parts[1]) {
    const encodedMessage = parts[1];
    const hexx = encodedMessage.toString(); // force conversion
    for (let k = 0; k < hexx.length && hexx.slice(k, k + 2) !== '00'; k += 2) {
      message += String.fromCharCode(parseInt(hexx.slice(k, k + 2), 16));
    }
  }
  return message;
}

// Explorer times arrive in seconds and are occasionally absent or non-numeric
// (pending txs, etherscan-compatible variants omitting timeStamp) — normalize
// to finite ms so rendering and timestamp sorts never see NaN.
function explorerTimeToMs(seconds: unknown): number {
  const ms = Number(seconds) * 1000;
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function processTransaction(
  insightTx: transactionInsight,
  address: string,
  decimals: number,
): transaction {
  const vins = insightTx.vin;
  const vouts = insightTx.vout;

  let numberofvins = vins.length;
  let numberofvouts = vouts.length;

  let message = '';

  let amountSentInItx = new BigNumber(0);
  let amountReceivedInItx = new BigNumber(0);
  while (numberofvins > 0) {
    numberofvins -= 1;
    const jsonvin = vins[numberofvins];
    if (jsonvin.addr && jsonvin.addr === address) {
      // my address is sending
      const satsSent = new BigNumber(jsonvin.value).multipliedBy(
        new BigNumber(10 ** decimals),
      );
      amountSentInItx = amountSentInItx.plus(satsSent);
    }
  }

  let receiver = address;

  while (numberofvouts > 0) {
    numberofvouts -= 1;
    const jsonvout = vouts[numberofvouts];
    if (jsonvout.scriptPubKey.addresses) {
      if (jsonvout.scriptPubKey.addresses[0] === address) {
        // my address is receiving
        const amountReceived = new BigNumber(jsonvout.value).multipliedBy(
          new BigNumber(10 ** decimals),
        );
        amountReceivedInItx = amountReceivedInItx.plus(amountReceived);
      } else if (jsonvout.scriptPubKey.addresses[0]) {
        receiver = jsonvout.scriptPubKey.addresses[0];
      }
    }
    // check message
    if (jsonvout.scriptPubKey.asm) {
      const decodedMessage = decodeMessage(jsonvout.scriptPubKey.asm || '');
      if (decodedMessage) {
        message = decodedMessage;
      }
    }
  }

  const fee = new BigNumber(insightTx.fees || 0).multipliedBy(
    new BigNumber(10 ** decimals),
  );
  let amount = amountReceivedInItx.minus(amountSentInItx);
  if (amount.isNegative()) {
    amount = amount.plus(fee); // we were the ones sending fee
  }

  const tx: transaction = {
    txid: insightTx.txid,
    fee: fee.toFixed(),
    blockheight: insightTx.blockheight,
    timestamp: explorerTimeToMs(insightTx.time),
    amount: amount.toFixed(),
    message,
    size: insightTx.size,
    vsize: insightTx.vsize,
    receiver,
  };
  if (!insightTx.blockheight || insightTx.blockheight <= 0) {
    // add utxos
    const utxos: txIdentifier[] = [];
    vins.forEach((vin) => {
      const utxo = {
        txid: vin.txid,
        vout: vin.vout ?? vin.n,
      };
      utxos.push(utxo);
    });
    tx.utxos = utxos;
  }
  return tx;
}

function processTransactionBlockbook(
  blockbookTx: transactionBlockbook,
  address: string,
): transaction {
  const vins = blockbookTx.vin;
  const vouts = blockbookTx.vout;

  let numberofvins = vins.length;
  let numberofvouts = vouts.length;

  let message = '';

  let amountSentInItx = new BigNumber(0);
  let amountReceivedInItx = new BigNumber(0);
  while (numberofvins > 0) {
    numberofvins -= 1;
    const jsonvin = vins[numberofvins];
    if (jsonvin.isAddress && jsonvin.addresses[0] === address) {
      // my address is sending
      const satsSent = new BigNumber(jsonvin.value);
      amountSentInItx = amountSentInItx.plus(satsSent);
    }
  }

  let receiver = address;

  while (numberofvouts > 0) {
    numberofvouts -= 1;
    const jsonvout = vouts[numberofvouts];
    if (jsonvout.isAddress && jsonvout.addresses[0] === address) {
      // my address is receiving
      const amountReceived = new BigNumber(jsonvout.value);
      amountReceivedInItx = amountReceivedInItx.plus(amountReceived);
    } else if (jsonvout.isAddress && jsonvout.addresses[0]) {
      receiver = jsonvout.addresses[0];
    }
    // check message
    if (!jsonvout.isAddress) {
      const mess = jsonvout.addresses[0] || '';
      const messSplit = mess.split('OP_RETURN (');
      if (messSplit[1]) {
        message = messSplit[1].slice(0, -1);
      }
    }
  }

  const fee = new BigNumber(blockbookTx.fees || 0);
  let amount = amountReceivedInItx.minus(amountSentInItx);
  if (amount.isNegative()) {
    amount = amount.plus(fee); // we were the ones sending fee
  }

  const time = blockbookTx.blockTime || new Date().getTime() / 1000;

  const tx: transaction = {
    txid: blockbookTx.txid,
    fee: fee.toFixed(),
    blockheight: blockbookTx.blockHeight,
    timestamp: time * 1000,
    amount: amount.toFixed(),
    message,
    size: blockbookTx.size,
    vsize: blockbookTx.vsize,
    receiver,
  };

  if (!blockbookTx.blockHeight || blockbookTx.blockHeight <= 0) {
    // add utxos
    const utxos: txIdentifier[] = [];
    vins.forEach((vin) => {
      const utxo = {
        txid: vin.txid,
        vout: vin.vout ?? vin.n,
      };
      utxos.push(utxo);
    });
    tx.utxos = utxos;
  }
  return tx;
}

// if I am receiving, we take blockchain fee as a fee. If I am sending, we show total fee.
export function processTransactionTokenScan(
  tx: etherscan_token_tx,
  address: string,
): transaction {
  // Contract creations (and some explorer variants) omit `to` — fall back to
  // the created contract address so the transfer correctly shows as outgoing.
  const receiver = tx.to || tx.contractAddress || '';
  let amount = tx.value || '0';
  if (address.toLowerCase() !== receiver.toLowerCase()) {
    amount = '-' + amount;
  }
  const { gasUsed, gasPrice } = tx;
  const totalGas = new BigNumber(gasUsed ?? 0).multipliedBy(
    new BigNumber(gasPrice ?? 0),
  );
  const tran: transaction = {
    type: 'evm',
    txid: tx.hash,
    fee: totalGas.toFixed(),
    blockheight: Number(tx.blockNumber),
    timestamp: explorerTimeToMs(tx.timeStamp),
    amount,
    message: '',
    receiver,
    isError: false,
    decimals: Number(tx.tokenDecimal),
    tokenSymbol: tx.tokenSymbol,
    contractAddress: tx.contractAddress,
  };
  return tran;
}

export function processTransactionsTokensScan(
  transactions: etherscan_token_tx[],
  address: string,
): transaction[] {
  const txs = [];
  for (const tx of transactions) {
    const processedTransaction = processTransactionTokenScan(tx, address);
    txs.push(processedTransaction);
  }
  return txs;
}

// if I am receiving, we take blockchain fee as a fee. If I am sending, we show total fee.
export function processTransactionInternalScan(
  txGroup: etherscan_internal_tx[],
  address: string,
  chain: keyof cryptos,
): transaction {
  const tran: transaction = {
    type: 'evm',
    txid: txGroup[0].hash,
    blockheight: Number(txGroup[0].blockNumber),
    timestamp: explorerTimeToMs(txGroup[0].timeStamp),
    message: '',
    isError: !!txGroup[0].isError,
    receiver: '',
    fee: '0',
    amount: '0',
  };

  let amountSending = new BigNumber(0);
  let amountReceiving = new BigNumber(0);

  for (const tx of txGroup) {
    if (!tx.to) {
      continue;
    }
    if (tx.from.toLowerCase() === address.toLowerCase()) {
      if (
        tx.to.toLowerCase() ===
        blockchains[chain].entrypointAddress.toLowerCase()
      ) {
        tran.fee = new BigNumber(tran.fee)
          .plus(new BigNumber(tx.value || 0))
          .toFixed();
      } else {
        amountSending = amountSending.plus(new BigNumber(tx.value || 0));
      }
    }
    if (tx.to.toLowerCase() === address.toLowerCase()) {
      amountReceiving = amountReceiving.plus(new BigNumber(tx.value || 0));
    }
    if (
      tx.to.toLowerCase() !== blockchains[chain].entrypointAddress.toLowerCase()
    ) {
      tran.receiver = tx.to;
    }
  }

  const totalAmount = amountReceiving.minus(amountSending);
  tran.amount = totalAmount.toFixed();
  return tran;
}

export function processTransactionsInternalScan(
  transactions: etherscan_internal_tx[],
  address: string,
  chain: keyof cryptos,
): transaction[] {
  const txs = [];
  const groupedTxs: Record<string, etherscan_internal_tx[]> = {};
  // if hash is the same, treat it as one transaction
  for (const tx of transactions) {
    if (!groupedTxs[tx.hash]) {
      groupedTxs[tx.hash] = [tx];
    } else {
      groupedTxs[tx.hash].push(tx);
    }
  }
  for (const txGroup of Object.keys(groupedTxs)) {
    const processedTransaction = processTransactionInternalScan(
      groupedTxs[txGroup],
      address,
      chain,
    );
    txs.push(processedTransaction);
  }
  return txs;
}

export function processTransactionExternalScan(
  tx: etherscan_external_tx,
  address: string,
): transaction {
  // Contract creations (and some explorer variants) omit `to` — an absent
  // receiver can never equal our address, so the value shows as outgoing.
  const receiver = tx.to || '';
  let amount = tx.value || '0';
  if (address.toLowerCase() !== receiver.toLowerCase()) {
    amount = '-' + amount;
  }
  const { gasUsed, gasPrice } = tx;
  const totalGas = new BigNumber(gasUsed ?? 0).multipliedBy(
    new BigNumber(gasPrice ?? 0),
  );
  const tran: transaction = {
    type: 'evm',
    txid: tx.hash,
    fee: totalGas.toFixed(),
    blockheight: Number(tx.blockNumber),
    timestamp: explorerTimeToMs(tx.timeStamp),
    amount,
    message: '',
    receiver,
    isError: !!tx.isError,
  };
  return tran;
}

export function processTransactionsExternalScan(
  transactions: etherscan_external_tx[],
  address: string,
): transaction[] {
  const txs = [];
  for (const tx of transactions) {
    const processedTransaction = processTransactionExternalScan(tx, address);
    txs.push(processedTransaction);
  }
  return txs;
}

async function fetchSolanaTransactionsPage(
  address: string,
  chain: keyof cryptos,
  limit: number,
  before?: string,
): Promise<transaction[]> {
  // Public devnet RPC accepts up to 1000 signatures per call; per-tx parsing
  // is a separate RPC each, so callers should pick a sensible batch size.
  const cappedLimit = Math.max(1, Math.min(1000, limit));
  const backendConfig = backends()[chain];
  const url = `https://${backendConfig.node}`;
  const sigsParams: { limit: number; before?: string } = { limit: cappedLimit };
  if (before) sigsParams.before = before;
  const sigsResp = await axios.post<{
    result: Array<{
      signature: string;
      slot: number;
      blockTime: number | null;
      err: unknown;
    }>;
  }>(url, {
    id: Date.now(),
    jsonrpc: '2.0',
    method: 'getSignaturesForAddress',
    params: [address, sigsParams],
  });
  const sigs = sigsResp.data.result ?? [];
  if (sigs.length === 0) return [];

  const txs: transaction[] = [];
  for (const sigEntry of sigs) {
    try {
      type ParsedTransferInstruction = {
        parsed?:
          | {
              type?: string;
              info?: {
                source?: string;
                destination?: string;
                lamports?: number;
              };
            }
          | string;
        program?: string;
        programId?: string;
      };
      type ParsedTokenBalance = {
        accountIndex: number;
        mint: string;
        owner?: string;
        uiTokenAmount: {
          amount: string;
          decimals: number;
        };
      };
      const txResp = await axios.post<{
        result: {
          meta: {
            err: unknown;
            fee: number;
            preBalances: number[];
            postBalances: number[];
            preTokenBalances?: ParsedTokenBalance[];
            postTokenBalances?: ParsedTokenBalance[];
            innerInstructions?: Array<{
              index: number;
              instructions: ParsedTransferInstruction[];
            }>;
          } | null;
          transaction: {
            message: {
              accountKeys: Array<{ pubkey: string }>;
              instructions?: ParsedTransferInstruction[];
            };
          };
          blockTime: number | null;
          slot: number;
        } | null;
      }>(url, {
        id: Date.now(),
        jsonrpc: '2.0',
        method: 'getTransaction',
        params: [
          sigEntry.signature,
          {
            encoding: 'jsonParsed',
            commitment: 'confirmed',
            maxSupportedTransactionVersion: 0,
          },
        ],
      });
      const tx = txResp.data.result;
      if (!tx || !tx.meta) continue;
      const keys = tx.transaction.message.accountKeys;
      const idx = keys.findIndex((k) => k.pubkey === address);
      // Fee payer = first signer (Account 0). For SSP Solana sends this is
      // the paymaster, and the vault pays a cost-recovery transfer to it
      // in-band. Attribute that transfer as the user's fee.
      const feePayer = keys[0]?.pubkey;
      const allInstructions: ParsedTransferInstruction[] = [
        ...(tx.transaction.message.instructions ?? []),
        ...(tx.meta.innerInstructions?.flatMap((g) => g.instructions) ?? []),
      ];
      let paymasterFeeLamports = 0;
      let outgoingLamports = 0;
      let incomingLamports = 0;
      let primaryReceiver = '';
      let memoText = '';
      for (const ix of allInstructions) {
        if (ix.program === 'spl-memo') {
          // Parsed memo can be a bare string OR an object — both shapes seen
          // in different RPC versions. Take the first non-empty one.
          if (typeof ix.parsed === 'string' && ix.parsed && !memoText) {
            memoText = ix.parsed;
          }
          continue;
        }
        if (ix.program !== 'system') continue;
        if (typeof ix.parsed !== 'object' || !ix.parsed) continue;
        if (ix.parsed.type !== 'transfer') continue;
        const info = ix.parsed.info;
        if (!info || typeof info.lamports !== 'number') continue;
        const lamports = info.lamports;
        if (info.source === address) {
          if (info.destination === feePayer) {
            paymasterFeeLamports += lamports;
          } else {
            outgoingLamports += lamports;
            if (!primaryReceiver && info.destination) {
              primaryReceiver = info.destination;
            }
          }
        } else if (info.destination === address) {
          incomingLamports += lamports;
        }
      }
      // If we are the fee payer (not the SSP case but defensively), include
      // the L1 network fee.
      const networkFee = feePayer === address ? (tx.meta.fee ?? 0) : 0;

      // SPL transfer detection. `system`-only walking misses SPL Token
      // Program ixs entirely, so the wallet's own SPL sends used to render
      // with amount = paymaster fee (in SOL), no symbol, no mint. Use the
      // tx's pre/postTokenBalances tables instead: any owner-attributed
      // delta on a token account belonging to `address` is the true
      // SPL movement, and the counterparty's owner is the receiver.
      type Delta = {
        delta: bigint;
        mint: string;
        owner: string;
        decimals: number;
      };
      const preTok = tx.meta.preTokenBalances ?? [];
      const postTok = tx.meta.postTokenBalances ?? [];
      const preTokMap = new Map<number, ParsedTokenBalance>();
      const postTokMap = new Map<number, ParsedTokenBalance>();
      for (const b of preTok) preTokMap.set(b.accountIndex, b);
      for (const b of postTok) postTokMap.set(b.accountIndex, b);
      const tokenDeltas: Delta[] = [];
      const tokenIndices = new Set<number>([
        ...preTokMap.keys(),
        ...postTokMap.keys(),
      ]);
      for (const i of tokenIndices) {
        const pre = preTokMap.get(i);
        const post = postTokMap.get(i);
        const owner = post?.owner ?? pre?.owner ?? '';
        const mint = post?.mint ?? pre?.mint ?? '';
        const decimals =
          post?.uiTokenAmount.decimals ?? pre?.uiTokenAmount.decimals ?? 0;
        const preAmt = BigInt(pre?.uiTokenAmount.amount ?? '0');
        const postAmt = BigInt(post?.uiTokenAmount.amount ?? '0');
        const delta = postAmt - preAmt;
        if (delta !== 0n) {
          tokenDeltas.push({ delta, mint, owner, decimals });
        }
      }
      const ourSplChange = tokenDeltas.find((c) => c.owner === address);
      const splCounterparty = ourSplChange
        ? tokenDeltas.find(
            (c) =>
              c.mint === ourSplChange.mint &&
              c.owner !== address &&
              c.delta === -ourSplChange.delta,
          )
        : undefined;

      let amount = '0';
      let txType = 'sol';
      let txReceiver = primaryReceiver;
      let txDecimals = blockchains[chain].decimals;
      let txTokenSymbol: string | undefined;
      let txContract: string | undefined;
      if (ourSplChange) {
        // SPL transfer touches our address. Use the token delta as the
        // primary amount; the SOL fee is still surfaced via `fee`.
        amount = ourSplChange.delta.toString();
        txType = 'token';
        txDecimals = ourSplChange.decimals;
        txContract = ourSplChange.mint;
        const knownToken = blockchains[chain].tokens.find(
          (t) => t.contract === ourSplChange.mint,
        );
        txTokenSymbol = knownToken?.symbol;
        if (splCounterparty?.owner) {
          txReceiver = splCounterparty.owner;
        }
      } else if (outgoingLamports > 0) {
        amount = String(-outgoingLamports);
      } else if (incomingLamports > 0) {
        amount = String(incomingLamports);
      } else if (idx >= 0) {
        // Fallback: no parsed system-program transfers (e.g. program CPI)
        // and no SPL token-balance delta for us. Use raw vault balance
        // delta + add back the paymaster fee so the displayed amount is
        // the real transfer size, not transfer+fee.
        const delta = tx.meta.postBalances[idx] - tx.meta.preBalances[idx];
        amount = String(delta + paymasterFeeLamports);
      }
      txs.push({
        txid: sigEntry.signature,
        blockheight: tx.slot,
        // blockTime is Unix SECONDS — every other chain path stores ms, and
        // the merged activity feed sorts on this value (raw seconds would
        // sink Solana txs below all other chains and render as 1970). Stale
        // cached seconds-records self-heal on the next wholesale cache write.
        timestamp: (tx.blockTime ?? 0) * 1000,
        fee: String(paymasterFeeLamports + networkFee),
        amount,
        message: memoText,
        receiver: txReceiver,
        type: txType,
        isError: tx.meta.err != null,
        decimals: txDecimals,
        ...(txTokenSymbol && { tokenSymbol: txTokenSymbol }),
        ...(txContract && { contractAddress: txContract }),
      });
    } catch (e) {
      console.log('[SOL tx fetch] failed', sigEntry.signature, e);
    }
  }
  return txs.sort((a, b) => b.timestamp - a.timestamp);
}

/** Etherscan-style `result`: the tx array, or [] for error strings / junk rows. */
function explorerResultList<T extends { hash?: string }>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  return (result as unknown[]).filter(
    (tx): tx is T =>
      !!tx && typeof tx === 'object' && typeof (tx as T).hash === 'string',
  );
}

export async function fetchAddressTransactions(
  address: string,
  chain: keyof cryptos,
  from: number,
  to: number,
  page = 1,
): Promise<transaction[]> {
  try {
    const backendConfig = backends()[chain];
    if (blockchains[chain].chainType === 'tron') {
      // TronGrid v1: the vault's Executed events joined with TRC-20, internal
      // and direct transfers, poisoning-filtered (contract §6, §5.8). Never
      // the insight/blockbook fall-through below.
      return await fetchTronTransactions(address, chain, from, to);
    }
    if (blockchains[chain].chainType === 'evm') {
      const params = {
        module: 'account',
        startblock: 0,
        endblock: 99999999,
        page: page,
        offset: to - from, // number of txs per page
        sort: 'desc',
        address,
        action: 'txlist',
      };

      const url = `https://${backendConfig.api}`;

      const responseExternal = await axios.get<etherscan_call_external_txs>(
        url,
        { params },
      );
      // Etherscan-style APIs return `result` as an error STRING on failure
      // (rate limit, unsupported chain…). Iterating that string yields one
      // bogus "transaction" per character with no value/hash, which rendered
      // as amount "-undefined" and crashed the history table.
      const externalTxs = explorerResultList<etherscan_external_tx>(
        responseExternal.data.result,
      );
      const externalTxsProcessed = processTransactionsExternalScan(
        externalTxs,
        address,
      );

      params.action = 'txlistinternal';
      const responseInternal = await axios.get<etherscan_call_internal_txs>(
        url,
        { params },
      );
      const internalTxs = explorerResultList<etherscan_internal_tx>(
        responseInternal.data.result,
      );
      const internalTxsProcessed = processTransactionsInternalScan(
        internalTxs,
        address,
        chain,
      );

      params.action = 'tokentx';
      const responseTokens = await axios.get<etherscan_call_token_txs>(url, {
        params,
      });
      const tokenTxs = explorerResultList<etherscan_token_tx>(
        responseTokens.data.result,
      );
      const tokenTxsProcessed = processTransactionsTokensScan(
        tokenTxs,
        address,
      );

      let allTransactions = [...externalTxsProcessed, ...internalTxsProcessed];

      // replace allTransactions transaction with tokenTxsProcessed transaction in case that it is the same txid and value of allTransactions transaction is 0
      for (const tx of tokenTxsProcessed) {
        if (
          allTransactions.find((t) => t.txid === tx.txid && t.amount === '0')
        ) {
          allTransactions = allTransactions.map((t) =>
            t.txid === tx.txid ? tx : t,
          );
        } else {
          allTransactions.push(tx);
        }
      }

      return allTransactions.sort((a, b) => b.timestamp - a.timestamp);
    } else if (blockchains[chain].chainType === 'sol') {
      // Public devnet RPC is rate-limited; cap UI-list page to 25.
      // CSV export uses fetchSolanaTransactionsPage directly with cursor.
      const limit = Math.max(1, Math.min(25, to - from));
      return fetchSolanaTransactionsPage(address, chain, limit);
    } else if (blockchains[chain].backend === 'blockbook') {
      const pageSize = to - from;
      const url = `https://${backendConfig.node}/api/v2/address/${address}?pageSize=${pageSize}&details=txs&page=${page}`;
      const response = await axios.get<transacitonsBlockbook>(url);
      const txs = [];
      for (const tx of response.data.transactions || []) {
        const processedTransaction = processTransactionBlockbook(tx, address);
        txs.push(processedTransaction);
      }
      return txs;
    } else {
      const url = `https://${backendConfig.node}/api/addrs/${address}/txs?from=${from}&to=${to}`;
      const response = await axios.get<transacitonsInsight>(url);
      const txs = [];
      for (const tx of response.data.items || []) {
        const processedTransaction = processTransaction(
          tx,
          address,
          blockchains[chain].decimals,
        );
        txs.push(processedTransaction);
      }
      return txs;
    }
  } catch (error) {
    console.log(error);
    throw error;
  }
}

export async function fetchAllAddressTransactions(
  address: string,
  chain: keyof cryptos,
): Promise<transaction[]> {
  if (blockchains[chain].chainType === 'tron') {
    // One pass over every source: the "while the page is full" loop below
    // would stop early whenever dust / spoofed rows are dropped from a page.
    return fetchAllTronTransactions(address, chain);
  }
  const txs = [];
  let page = 1;
  let from = 0;
  let to = 50;
  let txsPage: transaction[] = [];
  do {
    txsPage = await fetchAddressTransactions(address, chain, from, to, page); // 50 txs per page is maximum usually
    if (txsPage) {
      txs.push(...txsPage);
      page++;
      from = to;
      to = to + 50;
    }
  } while (txsPage.length >= 50 || page === 1);
  return txs;
}

export interface VaultDecodedRecipient {
  address: string;
  amount: string; // base units (satoshis / wei)
  // TRON: one Op can pay different assets; each recipient carries its own.
  symbol?: string;
  decimals?: number;
  tokenContract?: string;
  // TRON vault self-call (cancel nonce, staking): shown instead of an amount.
  label?: string;
}

export interface VaultDecodedTx {
  sender: string;
  recipients: VaultDecodedRecipient[];
  fee: string; // base units
  tokenSymbol?: string;
  tokenContract?: string;
  tokenDecimals?: number;
  /**
   * Token metadata provenance. true = decimals/symbol come from this device's
   * own token list keyed by contract/mint (or, for decimals, from the signed
   * bytes); false = the token is unknown to this device: amounts must be shown
   * in raw base units next to the contract/mint with an "unverified token"
   * banner. undefined = native asset.
   */
  tokenVerified?: boolean;
  /** Raw inner calldata of a contract call the decoder refused to interpret. */
  callData?: string;
  /**
   * Any value here means the decode FAILED CLOSED: the transaction must not be
   * signed (the sign control is disabled and handleSign refuses).
   */
  // TRON: the fee may be paid in USDT (its own symbol/decimals).
  feeSymbol?: string;
  feeDecimals?: number;
  error?: string;
}

/**
 * Decode a vault transaction from raw TX data for independent verification.
 * Unlike decodeTransactionForApproval() which handles single-recipient legacy 2-of-2,
 * this supports multiple recipients (enterprise vaults) and returns base-unit amounts.
 *
 * UTXO: decodes TX hex → extracts all non-change outputs as recipients.
 * EVM: parses UserOperation JSON → decodes callData → extracts execute/transfer.
 *
 * @param rawTx - Raw unsigned TX hex (UTXO) or UserOperation JSON string (EVM)
 * @param chain - Blockchain identifier
 * @param inputAmounts - Per-input amounts in base units (for UTXO fee calculation)
 * @param importedTokens - User-imported tokens for ERC-20 symbol lookup (wallet only)
 */
export function decodeVaultTransaction(
  rawTx: string,
  chain: keyof cryptos,
  inputAmounts: string[] = [],
  importedTokens: Token[] = [],
  inputScripts?: { witnessScript?: string; redeemScript?: string },
): VaultDecodedTx {
  try {
    if (blockchains[chain].chainType === 'tron') {
      // rawTx is the enterprise `tronOp` JSON ({network, vault, signers,
      // threshold, op}), never hex: the proposal's rawUnsignedTx is only the
      // digest. Vault derivation and the enterprise policy decode are
      // checked here; the sign screen additionally binds the Op to
      // rawUnsignedTx and requires its own leaf in `signers`
      // (EnterpriseVaultSignTx).
      return verifyTronEnterpriseProposal({
        chain,
        tronOp: rawTx,
        feeCeilings: tronEnterpriseFeeCeilings(chain, 0),
        importedTokens,
      }).decoded;
    }
    if (blockchains[chain].chainType === 'evm') {
      return decodeVaultEvmTransaction(rawTx, chain, importedTokens);
    }
    return decodeVaultUtxoTransaction(rawTx, chain, inputAmounts, inputScripts);
  } catch (error) {
    return {
      sender: '',
      recipients: [],
      fee: '0',
      error:
        error instanceof Error ? error.message : 'Failed to decode transaction',
    };
  }
}

function decodeVaultUtxoTransaction(
  rawTx: string,
  chain: keyof cryptos,
  inputAmounts: string[],
  inputScripts?: { witnessScript?: string; redeemScript?: string },
): VaultDecodedTx {
  const libID = getLibId(chain);
  const cashAddrPrefix = blockchains[chain].cashaddr;
  const network = utxolib.networks[libID];

  const txb = utxolib.TransactionBuilder.fromTransaction(
    utxolib.Transaction.fromHex(rawTx, network),
    network,
  );

  // Derive sender address from first input's script.
  // For unsigned TXs the scripts aren't embedded in the raw hex, so we also
  // accept them from inputDetails metadata (witnessScript/redeemScript from
  // the vault address generation, stored in the proposal).
  let senderAddress = '';

  // Try scripts from the raw TX first (available for partially-signed TXs)
  const txWitnessScript = txb.inputs[0].witnessScript;
  const txRedeemScript = txb.inputs[0].redeemScript;

  // Fall back to scripts from inputDetails metadata (always available)
  const witnessScript =
    txWitnessScript ||
    (inputScripts?.witnessScript
      ? Buffer.from(inputScripts.witnessScript, 'hex')
      : undefined);
  const redeemScript =
    txRedeemScript ||
    (inputScripts?.redeemScript
      ? Buffer.from(inputScripts.redeemScript, 'hex')
      : undefined);

  if (witnessScript && redeemScript) {
    // P2SH-P2WSH
    const scriptPubKey = utxolib.script.scriptHash.output.encode(
      utxolib.crypto.hash160(redeemScript),
    );
    senderAddress = utxolib.address.fromOutputScript(scriptPubKey, network);
  } else if (witnessScript) {
    // P2WSH
    const scriptPubKey = utxolib.script.witnessScriptHash.output.encode(
      utxolib.crypto.sha256(witnessScript),
    );
    senderAddress = utxolib.address.fromOutputScript(scriptPubKey, network);
  } else if (redeemScript) {
    // P2SH
    const scriptPubKey = utxolib.script.scriptHash.output.encode(
      utxolib.crypto.hash160(redeemScript),
    );
    senderAddress = utxolib.address.fromOutputScript(scriptPubKey, network);
  }

  // Extract all outputs — separate recipients from change
  const recipients: VaultDecodedRecipient[] = [];
  let totalOutputValue = new BigNumber(0);

  txb.tx.outs.forEach((out: output) => {
    if (out.value) {
      let address = utxolib.address.fromOutputScript(out.script, network);
      if (cashAddrPrefix) {
        address = toCashAddress(address);
      }
      totalOutputValue = totalOutputValue.plus(new BigNumber(out.value));
      // Outputs not matching sender are recipients; change goes back to sender
      let senderAddr = senderAddress;
      if (cashAddrPrefix) {
        senderAddr = toCashAddress(senderAddress);
      }
      if (address !== senderAddr) {
        recipients.push({
          address,
          amount: String(out.value),
        });
      }
    }
  });

  // Calculate fee: sum(inputs) - sum(outputs)
  let fee = '0';
  if (inputAmounts.length > 0) {
    const totalInputs = inputAmounts.reduce(
      (sum, a) => sum.plus(new BigNumber(a)),
      new BigNumber(0),
    );
    fee = totalInputs.minus(totalOutputValue).toFixed();
  }

  if (cashAddrPrefix && senderAddress) {
    senderAddress = toCashAddress(senderAddress);
  }

  return { sender: senderAddress, recipients, fee };
}

function decodeVaultEvmTransaction(
  rawTx: string,
  chain: keyof cryptos,
  importedTokens: Token[] = [],
): VaultDecodedTx {
  const multisigUserOpJSON = JSON.parse(rawTx) as userOperation;

  if (!multisigUserOpJSON.userOpRequest) {
    throw new Error('Invalid transaction format: missing userOpRequest');
  }

  const {
    callData,
    sender,
    callGasLimit,
    verificationGasLimit,
    preVerificationGas,
    maxFeePerGas,
  } = multisigUserOpJSON.userOpRequest;

  // Calculate fee in base units (wei)
  // maxFeePerGas already includes the priority fee — it is the maximum total
  // fee per gas unit (base fee + priority tip).
  const totalGasLimit = new BigNumber(callGasLimit)
    .plus(new BigNumber(verificationGasLimit))
    .plus(new BigNumber(preVerificationGas));
  const fee = totalGasLimit.multipliedBy(new BigNumber(maxFeePerGas)).toFixed();

  return decodeVaultEvmCalls({ sender, callData }, fee, chain, importedTokens);
}

/**
 * Fail-closed classification of a vault user operation's callData (port of
 * the SSP Key decoder, plus the C-4 call-safety rules).
 *
 * The ONLY shapes that decode without an error are:
 *  - native transfers: inner call with empty calldata and value > 0;
 *  - ERC-20 transfers: canonical `transfer(address,uint256)` with value 0.
 * `execute` and `executeBatch` are both decoded call by call; every call must
 * pass the call-safety rules (no self-call, no upgrade selector) and all calls
 * must move the same asset. Everything else — approve / transferFrom /
 * setApprovalForAll / unknown calldata / calldata with native value / an
 * undecodable account call — returns `error` (Sign disabled) and NEVER an
 * empty or fabricated recipient list.
 *
 * Token decimals and symbol come only from this device's own token list keyed
 * by contract; an unknown token is returned with `tokenVerified: false`.
 */
export function decodeVaultEvmCalls(
  op: { sender: unknown; callData: unknown },
  fee: string,
  chain: keyof cryptos,
  importedTokens: Token[] = [],
): VaultDecodedTx {
  const sender = typeof op.sender === 'string' ? op.sender : '';
  const result: VaultDecodedTx = { sender, recipients: [], fee };
  if (!/^0x[0-9a-fA-F]{40}$/.test(sender)) {
    result.error = 'User operation has no valid sender';
    return result;
  }
  if (typeof op.callData !== 'string') {
    result.error = 'User operation has no callData';
    return result;
  }

  let calls: EvmInnerCall[];
  try {
    calls = decodeAccountCallData(op.callData);
  } catch (error) {
    result.callData = op.callData;
    result.error =
      error instanceof Error ? error.message : 'Unexpected callData format';
    return result;
  }

  // Safety rules first, on EVERY call, before anything is classified.
  for (const call of calls) {
    const safety = checkEvmCallSafety(call, sender);
    if (!safety.ok) {
      result.callData = call.data;
      result.error = safety.message ?? 'Unsafe contract call refused';
      return result;
    }
  }

  // undefined = nothing classified yet, null = native, string = ERC-20.
  let asset: string | null | undefined;
  const recipients: VaultDecodedRecipient[] = [];
  for (const call of calls) {
    if (isEmptyCalldata(call.data)) {
      if (call.value === 0n) {
        result.error = 'Zero-value call without calldata';
        return result;
      }
      if (typeof asset === 'string') {
        result.error = 'Batch mixes native and token transfers';
        return result;
      }
      asset = null;
      recipients.push({ address: call.target, amount: call.value.toString() });
      continue;
    }

    // Non-empty calldata: a contract call whatever the value (C-4).
    const selector = calldataSelector(call.data);
    const label = riskySelectorName(selector) ?? selector ?? 'unknown';
    if (call.value !== 0n) {
      result.callData = call.data;
      result.tokenContract = call.target;
      result.error = `Contract call with native value attached (${label})`;
      return result;
    }
    const transfer = decodeErc20Transfer(call.data);
    if (!transfer) {
      result.callData = call.data;
      result.tokenContract = call.target;
      result.error = riskySelectorName(selector)
        ? `Contract call is not a token transfer (${label})`
        : `Could not decode the contract call (${label})`;
      return result;
    }
    if (
      asset === null ||
      (typeof asset === 'string' &&
        asset.toLowerCase() !== call.target.toLowerCase())
    ) {
      result.error = 'Batch mixes different assets';
      return result;
    }
    asset = call.target;
    recipients.push({
      address: transfer.recipient,
      amount: transfer.rawAmount.toString(),
    });
  }

  result.recipients = recipients;
  if (typeof asset === 'string') {
    const tokenContract = asset;
    result.tokenContract = tokenContract;
    const token = blockchains[chain].tokens
      .concat(importedTokens)
      .find(
        (t) =>
          !!t.contract &&
          t.contract.toLowerCase() === tokenContract.toLowerCase(),
      );
    if (token) {
      result.tokenSymbol = token.symbol;
      result.tokenDecimals = token.decimals;
      result.tokenVerified = true;
    } else {
      // Never fall back to relay-supplied decimals/symbol (H-14).
      result.tokenVerified = false;
    }
  } else {
    result.tokenSymbol = blockchains[chain].symbol;
  }
  return result;
}

interface output {
  script: Buffer;
  value: number;
}

export async function fetchDataForCSV(
  address: string,
  chain: keyof cryptos,
): Promise<csvTransaction[]> {
  const txs: transaction[] = [];
  const blockchainConfig = blockchains[chain];
  if (blockchainConfig.chainType === 'sol') {
    // Solana uses signature-cursor pagination, not from/to offsets.
    // Page through with `before` until a page comes back short.
    const pageSize = 100;
    let before: string | undefined;
    // Hard cap to avoid runaway loops on busy addresses.
    const maxPages = 50;
    for (let i = 0; i < maxPages; i++) {
      const page = await fetchSolanaTransactionsPage(
        address,
        chain,
        pageSize,
        before,
      );
      if (page.length === 0) break;
      txs.push(...page);
      if (page.length < pageSize) break;
      before = page[page.length - 1].txid;
    }
  } else if (blockchainConfig.chainType === 'tron') {
    // One pass over every TronGrid source (cursor paged) with the vault's
    // events paged as deep as the rows reach; see fetchAllTronTransactions.
    txs.push(...(await fetchAllTronTransactions(address, chain)));
  } else {
    let page = 1;
    let from = 0;
    let to = 50;
    let txsPage: transaction[] = [];
    do {
      txsPage = await fetchAddressTransactions(address, chain, from, to, page); // 50 txs per page is maximum usually
      if (txsPage) {
        txs.push(...txsPage);
        page++;
        from = to;
        to = to + 50;
      }
    } while (txsPage.length >= 50 || page === 1);
  }
  const data = [];
  for (const t of txs) {
    data.push({
      Timestamp: t.timestamp,
      Date: new Date(t.timestamp).toUTCString(),
      'Koinly Date': new Date(t.timestamp).toUTCString(),
      Amount: parseFloat(
        new BigNumber(t.amount)
          .dividedBy(
            new BigNumber(10).pow(t.decimals ?? blockchainConfig.decimals),
          )
          .toFixed(t.decimals ?? blockchainConfig.decimals),
      ),
      Currency: t.tokenSymbol || blockchainConfig.symbol,
      'Sent Amount': new BigNumber(t.amount)
        .dividedBy(
          new BigNumber(10).pow(t.decimals ?? blockchainConfig.decimals),
        )
        .isNegative()
        ? parseFloat(
            new BigNumber(t.amount)
              .dividedBy(
                new BigNumber(10).pow(t.decimals ?? blockchainConfig.decimals),
              )
              .toFixed(t.decimals ?? blockchainConfig.decimals),
          )
        : 0,
      'Sent Currency': t.tokenSymbol || blockchainConfig.symbol,
      'Received Amount': new BigNumber(t.amount)
        .dividedBy(
          new BigNumber(10).pow(t.decimals ?? blockchainConfig.decimals),
        )
        .isPositive()
        ? parseFloat(
            new BigNumber(t.amount)
              .dividedBy(
                new BigNumber(10).pow(t.decimals ?? blockchainConfig.decimals),
              )
              .toFixed(t.decimals ?? blockchainConfig.decimals),
          )
        : 0,
      'Received Currency': t.tokenSymbol || blockchainConfig.symbol,
      'Fee Amount': new BigNumber(t.amount) // ONLY add fee if I am sending to support koinly well
        .dividedBy(new BigNumber(10).pow(blockchainConfig.decimals))
        .isNegative()
        ? parseFloat(
            new BigNumber(t.fee)
              .dividedBy(
                new BigNumber(10).pow(
                  t.feeDecimals ?? blockchainConfig.decimals,
                ),
              )
              .toFixed(t.feeDecimals ?? blockchainConfig.decimals),
          )
        : 0,
      // TRON can pay its fee in USDT (feeSymbol); every other chain pays in
      // the native coin.
      'Fee Currency': t.feeSymbol || blockchainConfig.symbol,
      TxHash: t.txid,
      Note: t.message.length > 0 ? t.message : '-',
    });
  }
  return data;
}

export function decodeTransactionForApproval(
  rawTx: string,
  chain: keyof cryptos,
  importedTokens: Token[] = [],
) {
  try {
    if (blockchains[chain].chainType === 'tron') {
      // The tx payload is the ssp-tron-op JSON (contract §3), not hex. Never
      // falls through to utxolib below.
      return describeTronPayloadForApproval(rawTx, chain, importedTokens ?? []);
    }
    if (blockchains[chain].chainType === 'evm') {
      return decodeEVMTransactionForApproval(
        rawTx,
        chain,
        importedTokens ?? [],
      );
    }
    const libID = getLibId(chain);
    const decimals = blockchains[chain].decimals;
    const cashAddrPrefix = blockchains[chain].cashaddr;
    const network = utxolib.networks[libID];
    const txhex = rawTx;
    const txb = utxolib.TransactionBuilder.fromTransaction(
      utxolib.Transaction.fromHex(txhex, network),
      network,
    );
    let txReceiver = 'decodingError';
    let amount = '0';
    let senderAddress = '';

    if (txb.inputs[0].witnessScript && txb.inputs[0].redeemScript) {
      // p2sh-p2wsh
      const scriptPubKey = utxolib.script.scriptHash.output.encode(
        utxolib.crypto.hash160(txb.inputs[0].redeemScript),
      );
      senderAddress = utxolib.address.fromOutputScript(scriptPubKey, network);
    } else if (txb.inputs[0].witnessScript) {
      // p2wsh
      const scriptPubKey = utxolib.script.witnessScriptHash.output.encode(
        utxolib.crypto.sha256(txb.inputs[0].witnessScript),
      );
      senderAddress = utxolib.address.fromOutputScript(scriptPubKey, network);
    } else {
      // p2sh
      const scriptPubKey = utxolib.script.scriptHash.output.encode(
        utxolib.crypto.hash160(txb.inputs[0].redeemScript),
      );
      senderAddress = utxolib.address.fromOutputScript(scriptPubKey, network);
    }

    txb.tx.outs.forEach((out: output) => {
      if (out.value) {
        const address = utxolib.address.fromOutputScript(out.script, network);
        if (address !== senderAddress) {
          txReceiver = address;
          amount = new BigNumber(out.value)
            .dividedBy(new BigNumber(10 ** decimals))
            .toFixed();
        }
      }
    });
    if (txReceiver === 'decodingError') {
      // use first output as being the receiver
      const outOne = txb.tx.outs[0];
      if (outOne.value) {
        const address = utxolib.address.fromOutputScript(
          outOne.script,
          network,
        );
        txReceiver = address;
        amount = new BigNumber(outOne.value)
          .dividedBy(new BigNumber(10 ** decimals))
          .toFixed();
      }
    }
    if (cashAddrPrefix) {
      senderAddress = toCashAddress(senderAddress);
      txReceiver = toCashAddress(txReceiver);
    }
    const txInfo = {
      sender: senderAddress,
      receiver: txReceiver,
      amount,
    };
    return txInfo;
  } catch (error) {
    console.log(error);
    const txInfo = {
      sender: 'decodingError',
      receiver: 'decodingError',
      amount: 'decodingError',
    };
    return txInfo;
  }
}

interface decodedAbiData {
  functionName: string;
  args: [string, bigint, string];
}

interface userOperation {
  userOpRequest: {
    sender: string;
    callData: `0x${string}`;
    callGasLimit: `0x${string}`;
    verificationGasLimit: `0x${string}`;
    preVerificationGas: `0x${string}`;
    maxFeePerGas: `0x${string}`;
    maxPriorityFeePerGas: `0x${string}`;
  };
}

export function decodeEVMTransactionForApproval(
  rawTx: string,
  chain: keyof cryptos,
  importedTokens: Token[] = [],
) {
  try {
    let decimals = blockchains[chain].decimals;
    const multisigUserOpJSON = JSON.parse(rawTx) as userOperation;
    const {
      callData,
      sender,
      callGasLimit,
      verificationGasLimit,
      preVerificationGas,
      maxFeePerGas,
    } = multisigUserOpJSON.userOpRequest;

    const totalGasLimit = new BigNumber(callGasLimit)
      .plus(new BigNumber(verificationGasLimit))
      .plus(new BigNumber(preVerificationGas));

    // maxFeePerGas already includes the priority fee — do not add it again
    const totalFeeWei = totalGasLimit.multipliedBy(new BigNumber(maxFeePerGas));

    console.log(multisigUserOpJSON);

    // callGasLimit":"0x5ea6","verificationGasLimit":"0x11b5a","preVerificationGas":"0xdf89","maxFeePerGas":"0xee6b28000","maxPriorityFeePerGas":"0x77359400",

    const decodedData: decodedAbiData = decodeFunctionData({
      abi: abi.MultiSigSmartAccount_abi,
      data: callData,
    }) as decodedAbiData; // Cast decodedData to decodedAbiData type.

    let txReceiver = 'decodingError';
    let amount = '0';

    if (
      decodedData &&
      decodedData.functionName === 'execute' &&
      decodedData.args &&
      decodedData.args.length >= 3
    ) {
      txReceiver = decodedData.args[0];
      amount = new BigNumber(decodedData.args[1].toString())
        .dividedBy(new BigNumber(10 ** decimals))
        .toFixed();
    } else {
      throw new Error('Unexpected decoded data.');
    }

    const txInfo = {
      sender,
      receiver: txReceiver,
      amount,
      fee: totalFeeWei.toFixed(),
      token: '',
      tokenSymbol: '',
      decimals: 18,
      // Non-empty inner calldata is a contract call WHATEVER the value (C-4):
      // never let a value-carrying call render as a plain native send.
      contractCall: false,
    };

    const innerData = decodedData.args[2];
    if (amount !== '0' && !isEmptyCalldata(innerData)) {
      txInfo.contractCall = true;
      txInfo.tokenSymbol = blockchains[chain].symbol;
      return txInfo;
    }

    if (amount === '0') {
      txInfo.contractCall = !isEmptyCalldata(innerData);
      txInfo.token = decodedData.args[0];

      // find the token in our token list
      const token = blockchains[chain].tokens
        .concat(importedTokens)
        .find((t) => t.contract.toLowerCase() === txInfo.token.toLowerCase());
      if (token) {
        decimals = token.decimals;
        txInfo.tokenSymbol = token.symbol;
        txInfo.decimals = token.decimals;
      }
      const contractData: `0x${string}` = decodedData.args[2] as `0x${string}`;
      // most likely we are dealing with a contract call, sending some erc20 token
      // docode args[2] which is operation
      const decodedDataContract: decodedAbiData = decodeFunctionData({
        abi: erc20Abi,
        data: contractData,
      }) as unknown as decodedAbiData; // Cast decodedDataContract to decodedAbiData type.
      console.log(decodedDataContract);
      if (
        decodedDataContract &&
        decodedDataContract.functionName === 'transfer' &&
        decodedDataContract.args &&
        decodedDataContract.args.length >= 2
      ) {
        txInfo.receiver = decodedDataContract.args[0];
        txInfo.amount = new BigNumber(decodedDataContract.args[1].toString())
          .dividedBy(new BigNumber(10 ** decimals))
          .toFixed();
      }
    } else {
      txInfo.tokenSymbol = blockchains[chain].symbol;
    }

    return txInfo;
  } catch (error) {
    console.log(error);
    const txInfo = {
      sender: 'decodingError',
      receiver: 'decodingError',
      amount: 'decodingError',
      fee: 'decodingError',
      token: 'decodingError',
      tokenSymbol: 'decodingError',
      decimals: 18,
    };
    return txInfo;
  }
}
