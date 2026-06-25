/**
 * Gula Log — RPC Integration Test
 *
 * Tests the full gula_log transaction flow:
 *   1. Create a test account via admin keystore (:50003)
 *   2. Fund it via send from a faucet account (:50002)
 *   3. Submit gula_log transactions (:50002) and wait for inclusion
 *   4. Query the plugin custom RPC (:50010):
 *        GET /v1/query/feed
 *        GET /v1/query/feed/:address
 *        GET /v1/query/profile/:address
 *        GET /v1/query/leaderboard?sort_by=reputation
 *   5. Assert streak, reputation, and tier are correct
 *
 * Run: npx tsx src/rpc_test.ts
 */

import { randomBytes } from 'crypto';
import { bls12_381 } from '@noble/curves/bls12-381.js';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import protoRoot from './proto/index.cjs';
const types = protoRoot.types;
const google = protoRoot.google;

const QUERY_RPC_URL  = 'http://localhost:50002';
const ADMIN_RPC_URL  = 'http://localhost:50003';
const PLUGIN_RPC_URL = 'http://localhost:50010';
const NETWORK_ID     = 1n;
const CHAIN_ID       = 1n;
const TEST_PASSWORD  = 'testpassword123';

interface KeyGroup { address: string; publicKey: string; privateKey: string; }

function randomSuffix(): string { return randomBytes(4).toString('hex'); }
function hexToBase64(h: string): string { return Buffer.from(h, 'hex').toString('base64'); }
function hexToBytes(h: string): Uint8Array { return new Uint8Array(Buffer.from(h, 'hex')); }
function bytesToHex(b: Uint8Array): string { return Buffer.from(b).toString('hex'); }

async function post(url: string, body: string): Promise<string> {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    const text = await r.text();
    if (r.status >= 400) throw new Error(`HTTP ${r.status}: ${text}`);
    return text;
}

async function get(url: string): Promise<string> {
    const r = await fetch(url);
    const text = await r.text();
    if (r.status >= 400) throw new Error(`HTTP ${r.status}: ${text}`);
    return text;
}

async function keystoreNewKey(addr: string, nick: string, pw: string): Promise<string> {
    return JSON.parse(await post(`${addr}/v1/admin/keystore-new-key`, JSON.stringify({ nickname: nick, password: pw }))) as string;
}

async function keystoreGetKey(addr: string, address: string, pw: string): Promise<KeyGroup> {
    const p = JSON.parse(await post(`${addr}/v1/admin/keystore-get`, JSON.stringify({ address, password: pw })));
    return { address: p.address || p.Address || address, publicKey: p.publicKey || p.PublicKey, privateKey: p.privateKey || p.PrivateKey };
}

async function getHeight(rpc: string): Promise<bigint> {
    const r = JSON.parse(await post(`${rpc}/v1/query/height`, '{}')) as { height: number };
    return BigInt(r.height);
}

function signBLS(privHex: string, msg: Uint8Array): Uint8Array {
    const priv = hexToBytes(privHex);
    const hashed = bls12_381.longSignatures.hash(msg);
    const sigPoint = bls12_381.longSignatures.sign(hashed, priv);
    return bls12_381.longSignatures.Signature.toBytes(sigPoint);
}

function getSignBytes(msgType: string, typeUrl: string, msgBytes: Uint8Array, time: bigint, height: bigint, fee: bigint, networkId: bigint, chainId: bigint): Uint8Array {
    const anyMsg = google.protobuf.Any.create({ type_url: typeUrl, value: msgBytes });
    const txData: Record<string, unknown> = {
        messageType: msgType, msg: anyMsg, signature: null,
        createdHeight: Number(height), time: Number(time), fee: Number(fee),
        networkId: Number(networkId), chainId: Number(chainId)
    };
    return types.Transaction.encode(types.Transaction.create(txData)).finish();
}

async function submitGulaLogTx(
    key: KeyGroup,
    project: string,
    message: string,
    fee: bigint,
    height: bigint
): Promise<string> {
    const time     = BigInt(Date.now() * 1000);
    const typeUrl  = 'type.googleapis.com/types.MessageGulaLog';
    const msgType  = 'gula_log';
    const addrBuf  = Buffer.from(key.address, 'hex');
    const timestamp = Math.floor(Date.now() / 1000);

    const msgProto = types.MessageGulaLog.create({
        authorAddress: addrBuf,
        project,
        message,
        timestamp
    });
    const msgBytes = types.MessageGulaLog.encode(msgProto).finish();

    const signBytes = getSignBytes(msgType, typeUrl, msgBytes, time, height, fee, NETWORK_ID, CHAIN_ID);
    const sig       = signBLS(key.privateKey, signBytes);
    const pubKey    = hexToBytes(key.publicKey);

    const tx = {
        type:         msgType,
        msgTypeUrl:   typeUrl,
        msgBytes:     bytesToHex(msgBytes),
        signature:    { publicKey: bytesToHex(pubKey), signature: bytesToHex(sig) },
        time:         Number(time),
        createdHeight: Number(height),
        fee:          Number(fee),
        memo:         '',
        networkID:    Number(NETWORK_ID),
        chainID:      Number(CHAIN_ID)
    };

    return JSON.parse(await post(`${QUERY_RPC_URL}/v1/tx`, JSON.stringify(tx))) as string;
}

async function waitForTx(sender: string, txHash: string, timeoutMs = 60_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const r = JSON.parse(await post(`${QUERY_RPC_URL}/v1/query/txs-by-sender`, JSON.stringify({ address: sender, perPage: 20 }))) as { results: Array<{ txHash: string }> };
            if ((r.results || []).some(t => t.txHash === txHash)) return true;
        } catch { /* retry */ }
        await new Promise(r => setTimeout(r, 1000));
    }
    return false;
}

async function pollProfile(address: string, minLogs: number, timeoutMs = 60_000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const r = JSON.parse(await get(`${PLUGIN_RPC_URL}/v1/query/profile/${address}`)) as Record<string, unknown>;
            if ((r.totalLogs as number) >= minLogs) return r;
        } catch { /* retry */ }
        await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error(`Profile for ${address} did not reach totalLogs >= ${minLogs} within timeout`);
}

// ─────────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
    console.log('=== Gula Log Plugin Integration Test ===\n');

    // ── 0. Verify plugin RPC is up ────────────────────────────────────────
    console.log(`Checking plugin RPC at ${PLUGIN_RPC_URL}/health ...`);
    const health = JSON.parse(await get(`${PLUGIN_RPC_URL}/health`)) as { status: string };
    if (health.status !== 'ok') throw new Error(`Plugin health check failed: ${JSON.stringify(health)}`);
    console.log('Plugin RPC is healthy\n');

    // ── 1. Create test account ────────────────────────────────────────────
    const suffix = randomSuffix();
    console.log(`Step 1: Creating test account (gula_tester_${suffix}) ...`);
    const authorAddr = await keystoreNewKey(ADMIN_RPC_URL, `gula_tester_${suffix}`, TEST_PASSWORD);
    console.log(`  address: ${authorAddr}`);
    const authorKey  = await keystoreGetKey(ADMIN_RPC_URL, authorAddr, TEST_PASSWORD);

    // ── 2. Fund via faucet (reuse existing funded account from keystore) ──
    // Tip: run with a pre-funded account, or use a faucet tx if available.
    // For the tutorial we just log this step and proceed; the node genesis usually includes funds.
    console.log('\nStep 2: Note — ensure the test account has balance to pay fees.');
    console.log('        In a local dev node, genesis pre-funds validator accounts.');
    console.log('        For a fresh account, run a faucet tx first.\n');

    // ── 3. Submit first gula_log tx ───────────────────────────────────────
    let height = await getHeight(QUERY_RPC_URL);
    console.log(`Step 3: Submitting first gula_log tx (height=${height}) ...`);
    const tx1Hash = await submitGulaLogTx(authorKey, 'gula-log', 'shipped the plugin — streak engine wired up!', 0n, height);
    console.log(`  tx hash: ${tx1Hash}`);

    console.log('  Waiting for inclusion ...');
    if (!await waitForTx(authorAddr, tx1Hash, 60_000)) throw new Error('tx1 not included within 60s');
    console.log('  ✓ tx1 confirmed\n');

    // ── 4. Query profile ──────────────────────────────────────────────────
    console.log('Step 4: Polling plugin profile endpoint ...');
    const profile1 = await pollProfile(authorAddr, 1, 60_000);
    console.log(`  totalLogs=${profile1.totalLogs}  streak=${profile1.streak}  tier=${profile1.streakTier}  reputation=${profile1.reputation}`);
    if (profile1.totalLogs !== 1)  throw new Error(`totalLogs=${profile1.totalLogs}, want 1`);
    if (profile1.streak    !== 1)  throw new Error(`streak=${profile1.streak}, want 1`);
    if (profile1.streakTier !== 'starter') throw new Error(`tier=${profile1.streakTier}, want starter`);
    if ((profile1.reputation as number) < 1) throw new Error(`reputation=${profile1.reputation}, want >=1`);
    console.log('  ✓ Profile assertions passed\n');

    // ── 5. Submit second gula_log tx (same day — idempotent streak) ───────
    height = await getHeight(QUERY_RPC_URL);
    console.log(`Step 5: Submitting second gula_log tx same day (height=${height}) ...`);
    const tx2Hash = await submitGulaLogTx(authorKey, 'gula-log', 'second log same day — streak should stay at 1', 0n, height);
    if (!await waitForTx(authorAddr, tx2Hash, 60_000)) throw new Error('tx2 not included within 60s');
    console.log('  ✓ tx2 confirmed');

    const profile2 = await pollProfile(authorAddr, 2, 60_000);
    console.log(`  totalLogs=${profile2.totalLogs}  streak=${profile2.streak}`);
    if (profile2.totalLogs !== 2) throw new Error(`totalLogs=${profile2.totalLogs}, want 2`);
    if (profile2.streak    !== 1) throw new Error(`streak=${profile2.streak}, want 1 (same-day idempotent)`);
    console.log('  ✓ Same-day idempotency confirmed\n');

    // ── 6. Feed endpoint ──────────────────────────────────────────────────
    console.log('Step 6: Querying global feed ...');
    const feed = JSON.parse(await get(`${PLUGIN_RPC_URL}/v1/query/feed`)) as { total: number; items: unknown[] };
    console.log(`  total=${feed.total}  items=${feed.items.length}`);
    if (feed.total < 2) throw new Error(`feed.total=${feed.total}, want >=2`);

    console.log(`  Querying per-user feed for ${authorAddr} ...`);
    const userFeed = JSON.parse(await get(`${PLUGIN_RPC_URL}/v1/query/feed/${authorAddr}`)) as { total: number };
    console.log(`  user feed total=${userFeed.total}`);
    if (userFeed.total < 2) throw new Error(`user feed total=${userFeed.total}, want >=2`);
    console.log('  ✓ Feed endpoints verified\n');

    // ── 7. Leaderboard ────────────────────────────────────────────────────
    console.log('Step 7: Querying leaderboard (sort_by=reputation) ...');
    const lb = JSON.parse(await get(`${PLUGIN_RPC_URL}/v1/query/leaderboard?sort_by=reputation&limit=10`)) as { entries: Array<{ address: string; rank: number }> };
    console.log(`  entries returned: ${lb.entries.length}`);
    const myEntry = lb.entries.find(e => e.address === authorAddr);
    if (!myEntry) throw new Error(`Author ${authorAddr} not found in leaderboard`);
    console.log(`  Author rank: ${myEntry.rank}`);
    console.log('  ✓ Leaderboard verified\n');

    console.log('=== All assertions passed! ===');
    console.log('\nUseful curl commands:');
    console.log(`  curl ${PLUGIN_RPC_URL}/health`);
    console.log(`  curl '${PLUGIN_RPC_URL}/v1/query/feed'`);
    console.log(`  curl '${PLUGIN_RPC_URL}/v1/query/feed/${authorAddr}'`);
    console.log(`  curl '${PLUGIN_RPC_URL}/v1/query/profile/${authorAddr}'`);
    console.log(`  curl '${PLUGIN_RPC_URL}/v1/query/leaderboard?sort_by=streak'`);
}

main()
    .then(() => { console.log('\nTest completed successfully!'); process.exit(0); })
    .catch(err => { console.error('\nTest failed:', err); process.exit(1); });
