/**
 * rpc.ts — Gula Log custom RPC endpoints
 *
 * Port 50010  →  plugin's own HTTP server (this file)
 * Port 50002  →  Canopy node public RPC  (tx submit, account query, etc.)
 * Port 50003  →  Canopy node admin RPC   (keystore, faucet)
 *
 * Routes:
 *   GET /health
 *   GET /v1/query/feed[?page=1&page_size=20]          — paginated global log feed
 *   GET /v1/query/feed/:address[?page=1&page_size=20] — per-user feed
 *   GET /v1/query/profile/:address                    — user streak + reputation
 *   GET /v1/query/leaderboard?sort_by=reputation|streak|total_logs&limit=50
 */

import * as http from 'http';
import { Plugin, PLUGIN_BUILD, Unmarshal } from './plugin.js';
import { types } from '../proto/types.js';
import {
    KeyForProfile,

    GulaLogRangePrefix,
    ProfileRangePrefix
} from './contract.js';
import Long from 'long';

// ── Helpers ───────────────────────────────────────────────────────────────────

function randQueryId(): Long {
    return Long.fromNumber(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));
}

function hexToBytes(h: string): Uint8Array {
    return new Uint8Array(Buffer.from(h, 'hex'));
}

function writeJSON(res: http.ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(payload);
}

function writeError(res: http.ServerResponse, status: number, msg: string): void {
    writeJSON(res, status, { error: msg });
}

function parsePagination(url: URL): { page: number; pageSize: number } {
    const page     = Math.max(1,   parseInt(url.searchParams.get('page')      || '1',  10));
    const pageSize = Math.min(100, Math.max(1, parseInt(url.searchParams.get('page_size') || '20', 10)));
    return { page, pageSize };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function longToNum(v: any): number {
    if (Long.isLong(v)) return v.toNumber();
    return (v as number) || 0;
}

// ── Feed handler ──────────────────────────────────────────────────────────────

async function handleFeed(plugin: Plugin, url: URL, addressHex: string | null, res: http.ServerResponse): Promise<void> {
    const { page, pageSize } = parsePagination(url);

    // Range-scan all GulaLog records (newest first via reverse=true)
    const [resp, err] = await plugin.queryState(0, {
        ranges: [{
            queryId: randQueryId(),
            prefix:  GulaLogRangePrefix(),
            limit:   10_000, // fetch all; paginate in-process
            reverse: true
        }]
    });

    if (err) { writeError(res, 500, err.msg); return; }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries: any[] = resp?.results?.[0]?.entries ?? [];
    const logs = [];

    for (const entry of entries) {
        try {
            const [rec, rErr] = Unmarshal(entry.value, types.GulaLog);
            if (rErr || !rec) continue;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const r = rec as any;
            const authorHex = Buffer.from(r.authorAddress || []).toString('hex');

            // Filter by address if requested
            if (addressHex && authorHex !== addressHex.toLowerCase()) continue;

            logs.push({
                id:            longToNum(r.id),
                authorAddress: authorHex,
                project:       r.project || '',
                message:       r.message || '',
                timestamp:     longToNum(r.timestamp),
                blockHeight:   longToNum(r.blockHeight)
            });
        } catch { /* skip malformed entries */ }
    }

    const total  = logs.length;
    const offset = (page - 1) * pageSize;
    const items  = logs.slice(offset, offset + pageSize);

    writeJSON(res, 200, { items, total, page, pageSize, hasMore: offset + pageSize < total });
}

// ── Profile handler ───────────────────────────────────────────────────────────

async function handleProfile(plugin: Plugin, addressHex: string, res: http.ServerResponse): Promise<void> {
    if (!/^[0-9a-fA-F]{40}$/.test(addressHex)) { writeError(res, 400, 'invalid address (must be 40-char hex)'); return; }

    const addr = hexToBytes(addressHex);
    const [resp, err] = await plugin.queryState(0, {
        keys: [{ queryId: randQueryId(), key: KeyForProfile(addr) }]
    });

    if (err) { writeError(res, 500, err.msg); return; }

    const value = resp?.results?.[0]?.entries?.[0]?.value;
    if (!value || value.length === 0) { writeJSON(res, 200, { address: addressHex, totalLogs: 0, streak: 0, bestStreak: 0, reputation: 0, streakTier: 'starter', lastLogDate: null }); return; }

    const [profile, pErr] = Unmarshal(value, types.UserProfile);
    if (pErr || !profile) { writeError(res, 500, 'failed to decode profile'); return; }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const p = profile as any;

    writeJSON(res, 200, {
        address:     Buffer.from(p.address || []).toString('hex'),
        totalLogs:   longToNum(p.totalLogs),
        streak:      longToNum(p.streak),
        bestStreak:  longToNum(p.bestStreak),
        reputation:  longToNum(p.reputation),
        streakTier:  p.streakTier || 'starter',
        lastLogDate: p.lastLogDate || null,
        createdAt:   longToNum(p.createdAt),
        updatedAt:   longToNum(p.updatedAt)
    });
}

// ── Leaderboard handler ───────────────────────────────────────────────────────

async function handleLeaderboard(plugin: Plugin, url: URL, res: http.ServerResponse): Promise<void> {
    const sortBy = url.searchParams.get('sort_by') || 'reputation';
    const limit  = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10)));

    if (!['reputation', 'streak', 'total_logs'].includes(sortBy)) {
        writeError(res, 400, 'sort_by must be reputation|streak|total_logs');
        return;
    }

    const [resp, err] = await plugin.queryState(0, {
        ranges: [{
            queryId: randQueryId(),
            prefix:  ProfileRangePrefix(),
            limit:   10_000,
            reverse: false
        }]
    });

    if (err) { writeError(res, 500, err.msg); return; }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries: any[] = resp?.results?.[0]?.entries ?? [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const profiles: any[] = [];

    for (const entry of entries) {
        try {
            const [p, pErr] = Unmarshal(entry.value, types.UserProfile);
            if (pErr || !p) continue;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const pr = p as any;
            profiles.push({
                address:    Buffer.from(pr.address || []).toString('hex'),
                totalLogs:  longToNum(pr.totalLogs),
                streak:     longToNum(pr.streak),
                bestStreak: longToNum(pr.bestStreak),
                reputation: longToNum(pr.reputation),
                streakTier: pr.streakTier || 'starter',
                lastLogDate: pr.lastLogDate || null
            });
        } catch { /* skip malformed */ }
    }

    // Sort descending by the chosen key
    const key = sortBy === 'total_logs' ? 'totalLogs' : sortBy;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    profiles.sort((a: any, b: any) => (b[key] as number) - (a[key] as number));

    const entries2 = profiles.slice(0, limit).map((p, i) => ({ rank: i + 1, ...p }));
    writeJSON(res, 200, { sortBy, entries: entries2, total: entries2.length, generatedAt: Date.now() });
}

// ── StartRPCServer ────────────────────────────────────────────────────────────

export function StartRPCServer(plugin: Plugin): void {
    const addr = plugin.config.rpcAddress;
    if (!addr) { console.log('plugin RPC server disabled (no rpcAddress configured)'); return; }

    const server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://localhost');

        // Health
        if (url.pathname === '/health') {
            writeJSON(res, 200, { status: 'ok', plugin: 'gula-log', build: PLUGIN_BUILD, time: Date.now() });
            return;
        }

        // Global feed
        if (url.pathname === '/v1/query/feed') {
            void handleFeed(plugin, url, null, res);
            return;
        }

        // Per-user feed: /v1/query/feed/:address
        const feedMatch = url.pathname.match(/^\/v1\/query\/feed\/([0-9a-fA-F]{40})$/);
        if (feedMatch) {
            void handleFeed(plugin, url, feedMatch[1]!, res);
            return;
        }

        // Profile: /v1/query/profile/:address
        const profileMatch = url.pathname.match(/^\/v1\/query\/profile\/([0-9a-fA-F]{40})$/);
        if (profileMatch) {
            void handleProfile(plugin, profileMatch[1]!, res);
            return;
        }

        // Leaderboard
        if (url.pathname === '/v1/query/leaderboard') {
            void handleLeaderboard(plugin, url, res);
            return;
        }

        writeError(res, 404, 'not found');
    });

    const idx  = addr.lastIndexOf(':');
    const host = idx >= 0 ? addr.slice(0, idx) : '0.0.0.0';
    const port = idx >= 0 ? Number(addr.slice(idx + 1)) : Number(addr);

    server.listen(port, host, () => {
        console.log(`[gula-log] RPC server (${PLUGIN_BUILD}) listening on ${addr}`);
        console.log('[gula-log] Routes: /health  /v1/query/feed  /v1/query/feed/:address  /v1/query/profile/:address  /v1/query/leaderboard');
    });

    server.on('error', (err) => { console.error(`[gula-log] RPC server error: ${err.message}`); });
}
