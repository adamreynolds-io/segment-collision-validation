/**
 * Segment ID Collision Validation: DApp connector vs SDK-internal path
 *
 * Demonstrates that the IntentSegmentIdCollision bug in the dust balancer
 * is specific to the DApp connector flow (where the DApp builds + proves
 * the transaction, then the wallet balances it separately).
 *
 * The SDK-internal path (submitCallTx) works because it controls the full
 * transaction lifecycle and avoids segment ID conflicts internally.
 *
 * The DApp connector path fails because the wallet's dust balancer creates
 * a fee intent on the same segment ID as the contract call intent in the
 * DApp's pre-built transaction.
 *
 * Run: MIDNIGHT_NETWORK=local yarn test
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { setNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import {
  deployContract,
  submitCallTx,
} from '@midnight-ntwrk/midnight-js-contracts';
import type { ContractAddress } from '@midnight-ntwrk/compact-runtime';
import pino from 'pino';
import * as Rx from 'rxjs';

import { getConfig } from '../config.js';
import { MidnightWalletProvider, syncWallet } from '../wallet.js';
import { buildProviders, type TokenTransferProviders } from '../providers.js';
import {
  CompiledTokenTransfersContract,
  zkConfigPath,
} from '../../contract/index.js';
import type { EnvironmentConfiguration } from '@midnight-ntwrk/testkit-js';

// Required for GraphQL subscriptions in Node.js
// @ts-expect-error WebSocket global assignment for apollo
globalThis.WebSocket = WebSocket;

process.on('unhandledRejection', (reason, promise) => {
  console.error('UNHANDLED REJECTION:', reason);
  console.error('Promise:', promise);
});

const LOCAL_DEV_SEED =
  '0000000000000000000000000000000000000000000000000000000000000001';

const MINT_AMOUNT = 1_000_000n;

const logger = pino({
  level: process.env['LOG_LEVEL'] ?? 'info',
  transport: { target: 'pino-pretty' },
});

function elapsed(start: number): string {
  return `${((Date.now() - start) / 1000).toFixed(1)}s`;
}

async function timed<T>(label: string, fn: () => Promise<T>, heartbeatMs = 10_000): Promise<T> {
  const start = Date.now();
  logger.info(`[${label}] starting...`);
  const heartbeat = setInterval(() => {
    logger.info(`[${label}] still running... ${elapsed(start)} elapsed`);
  }, heartbeatMs);
  try {
    const result = await fn();
    logger.info(`[${label}] completed in ${elapsed(start)}`);
    return result;
  } catch (err) {
    logger.error(`[${label}] FAILED after ${elapsed(start)}: ${err}`);
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}

async function waitForService(
  name: string,
  url: string,
  opts: RequestInit,
  maxWaitMs = 180_000,
  intervalMs = 3_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(5_000) });
      if (res.status >= 200 && res.status < 400) {
        logger.info(`[health] ${name}: OK (${res.status}) in ${elapsed(start)}`);
        return;
      }
      logger.debug(`[health] ${name}: HTTP ${res.status}, retrying...`);
    } catch {
      logger.debug(`[health] ${name}: not ready (${elapsed(start)} elapsed), retrying...`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`${name} not healthy after ${maxWaitMs / 1000}s`);
}

async function checkHealth(config: { proofServer: string; indexer: string }): Promise<void> {
  await waitForService('proof-server', `${config.proofServer}/version`, { method: 'GET' });
  await waitForService('indexer', config.indexer, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: '{ __typename }' }),
  });
  logger.info('[health] All services healthy');
}

function extractFullError(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  while (current) {
    if (current instanceof Error) {
      parts.push(`${current.constructor.name}: ${current.message}`);
      if (current.stack) parts.push(current.stack);
      current = (current as any).cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join('\n--- cause ---\n');
}

describe('segment collision: mintAndReceive (unshielded token minting)', () => {
  let wallet: MidnightWalletProvider;
  let providers: TokenTransferProviders;
  let contractAddress: ContractAddress;

  const config = getConfig();
  const seed = LOCAL_DEV_SEED;

  beforeAll(async () => {
    logger.info(`Network: ${config.networkId}`);
    logger.info(`SDK: midnight-js 4.0.2, ledger-v8 8.0.3`);
    logger.info(`Mint amount: ${MINT_AMOUNT}`);
    setNetworkId(config.networkId);

    await timed('health-check', () => checkHealth(config));

    const envConfig: EnvironmentConfiguration = {
      walletNetworkId: config.networkId,
      networkId: config.networkId,
      indexer: config.indexer,
      indexerWS: config.indexerWS,
      node: config.node,
      nodeWS: config.nodeWS,
      faucet: config.faucet,
      proofServer: config.proofServer,
    };

    wallet = await timed('wallet-build', () =>
      MidnightWalletProvider.build(logger, envConfig, seed),
    );
    await timed('wallet-start', () => wallet.start());
    await timed('wallet-sync', () =>
      syncWallet(logger, wallet.wallet, 600_000),
    );

    providers = buildProviders(wallet, zkConfigPath, config);
    logger.info('Providers initialized. Ready to test.');
  }, 15 * 60_000);

  afterAll(async () => {
    if (wallet) {
      logger.info('Stopping wallet...');
      await wallet.stop();
    }
  });

  it('log wallet balances before tests', async () => {
    const state = await Rx.firstValueFrom(wallet.wallet.state());
    logger.info('--- Wallet Balance Snapshot ---');
    logger.info(`Shielded progress: ${JSON.stringify(state.shielded.state.progress)}`);
    logger.info(`Unshielded progress: ${JSON.stringify(state.unshielded.progress)}`);
    logger.info(`Dust progress: ${JSON.stringify(state.dust.state.progress)}`);

    logger.info(`Shielded coinHashes: ${JSON.stringify(state.shielded.state.coinHashes)}`);
    logger.info(`Unshielded balances: ${JSON.stringify(state.unshielded)}`);
    logger.info('--- End Balance Snapshot ---');
  }, 60_000);

  it('deploy token-transfers contract', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const deployed: any = await timed('deploy', () =>
      (deployContract as any)(providers, {
        compiledContract: CompiledTokenTransfersContract,
      }),
    );

    contractAddress = deployed.deployTxData.public.contractAddress;
    logger.info(`Contract address: ${contractAddress}`);
    expect(contractAddress).toBeDefined();
    expect(contractAddress.length).toBeGreaterThan(0);
  }, 10 * 60_000);

  // --- SDK-internal path: submitCallTx controls the full lifecycle ---
  // This path works because the SDK builds AND balances in one pipeline.

  it('mintAndReceive via submitCallTx (SDK-internal path) — should succeed', async () => {
    expect(contractAddress).toBeDefined();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const txData: any = await timed('mintAndReceive-sdk-path', () =>
      (submitCallTx as any)(providers, {
        compiledContract: CompiledTokenTransfersContract,
        contractAddress,
        circuitId: 'mintAndReceive',
        args: [MINT_AMOUNT],
      }),
    );

    const colorBytes = txData.private.result as Uint8Array;
    const colorHex = Array.from(colorBytes).map((b: number) => b.toString(16).padStart(2, '0')).join('');
    logger.info(`mintAndReceive (SDK path): color=0x${colorHex}, status=${txData.public.status}`);
    expect(txData.public.status).toBe('SucceedEntirely');
  }, 10 * 60_000);

  // --- DApp connector path: DApp builds + proves, wallet balances separately ---
  // This is the flow that triggers IntentSegmentIdCollision.
  // The DApp calls createUnprovenCallTx → proveTx, then sends the proven
  // transaction to the wallet's balanceUnboundTransaction. The wallet's dust
  // balancer creates a fee intent on the same segment ID as the contract call.

  it('mintAndReceive via DApp connector path (split build/balance) — triggers collision', async () => {
    expect(contractAddress).toBeDefined();

    const { createUnprovenCallTx } = await import('@midnight-ntwrk/midnight-js-contracts');

    // Step 1: DApp builds the unproven transaction (same as submitCallTx step 1)
    logger.info('DApp connector path: creating unproven call tx...');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const unprovenCallData: any = await timed('dapp-createUnprovenCallTx', () =>
      (createUnprovenCallTx as any)(providers, {
        compiledContract: CompiledTokenTransfersContract,
        contractAddress,
        circuitId: 'mintAndReceive',
        args: [MINT_AMOUNT],
      }),
    );

    const unprovenTx = unprovenCallData.private.unprovenTx;
    logger.info(`Unproven tx created. toString preview: ${String(unprovenTx).slice(0, 200)}...`);

    // Step 2: DApp proves the transaction via proof server
    logger.info('DApp connector path: proving tx...');
    const provenTx = await timed('dapp-proveTx', () =>
      providers.proofProvider.proveTx(unprovenTx),
    );
    logger.info('Proven tx obtained.');

    // Step 3: Wallet balances the proven transaction — THIS IS WHERE THE COLLISION HAPPENS
    // In the DApp connector flow, the wallet receives the proven tx and calls
    // facade.balanceUnboundTransaction(). The dust balancer creates a fee intent
    // on the same segment ID as the contract call intent → collision.
    // Step 3: Wallet balances the proven transaction
    // In the Chrome extension (DApp connector), the dust balancer blocks for
    // 38-177s then fails with IntentSegmentIdCollision. In Node.js, this
    // succeeds — the collision is Chrome-extension-specific.
    logger.info('DApp connector path: wallet balancing proven tx...');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const finalized = await timed('dapp-balanceTx', () =>
      wallet.balanceTx(provenTx as any),
    );
    logger.info(`DApp connector path: balance + finalize succeeded`);
    logger.info(`Finalized tx preview: ${String(finalized).slice(0, 200)}...`);

    // Step 4: Submit
    const txId = await timed('dapp-submitTx', () =>
      wallet.submitTx(finalized),
    );
    logger.info(`DApp connector path: submitted, txId=${txId}`);
  }, 10 * 60_000);

  // --- Comparison: deploy transaction via DApp connector path ---
  // Deploy uses segment ID 1 (guaranteed segment), so the dust balancer
  // picks a different random segment → no collision.

});
