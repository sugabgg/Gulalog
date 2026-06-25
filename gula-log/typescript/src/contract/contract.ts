/**
 * Gula Log — Contract
 *
 * Extends the Canopy TypeScript plugin template with the `gula_log` custom
 * transaction type.  The base `send` logic is retained unchanged.
 *
 * Custom transaction registered:
 *   message_type  = "gula_log"
 *   type_url      = "type.googleapis.com/types.MessageGulaLog"
 *
 * Custom state prefixes (outside the Canopy-reserved 1-15 range):
 *   100  →  GulaLog records (keyed by big-endian uint64 ID)
 *   101  →  LogCounter singleton
 *   102  →  UserProfile records (keyed by 20-byte address)
 */

import Long from 'long';
import { types } from '../proto/types.js';
import {
    IPluginError,
    ErrInsufficientFunds,
    ErrInvalidAddress,
    ErrInvalidAmount,
    ErrInvalidMessageCast,
    ErrTxFeeBelowStateLimit
} from './error.js';
import type { Plugin, Config } from './plugin.js';
import { JoinLenPrefix, FromAny, Unmarshal } from './plugin.js';
import { fileDescriptorProtos } from '../proto/descriptors.js';

// ── Validation limits ─────────────────────────────────────────────────────────
const MAX_PROJECT_LEN    = 64;
const MAX_MESSAGE_LEN    = 280;
const MAX_FUTURE_DRIFT_S = 600;   // 10 minutes
const MAX_PAST_DRIFT_S   = 86_400; // 24 hours

// ── Streak / reputation helpers ───────────────────────────────────────────────
type StreakTier = 'starter' | 'consistent_builder' | 'serious_builder' | 'legend';

const MILESTONE_DAYS   = new Set([1, 7, 30, 100]);
const MILESTONE_BONUS: Record<number, number> = { 7: 5, 30: 15, 100: 50 };

function tierFor(streak: number): StreakTier {
    if (streak >= 100) return 'legend';
    if (streak >= 30)  return 'serious_builder';
    if (streak >= 7)   return 'consistent_builder';
    return 'starter';
}

function computeStreak(
    currentStreak: number,
    lastLogDate:   string,
    logDate:       string
): { newStreak: number; milestoneReached: boolean } {
    if (!lastLogDate) {
        return { newStreak: 1, milestoneReached: MILESTONE_DAYS.has(1) };
    }
    const msPerDay = 86_400_000;
    const diffDays = Math.round(
        (new Date(logDate).getTime() - new Date(lastLogDate).getTime()) / msPerDay
    );
    let newStreak: number;
    if (diffDays === 0)      newStreak = currentStreak;
    else if (diffDays === 1) newStreak = currentStreak + 1;
    else                     newStreak = 1;
    const milestoneReached = newStreak !== currentStreak && MILESTONE_DAYS.has(newStreak);
    return { newStreak, milestoneReached };
}

function computeRepDelta(newStreak: number, milestoneReached: boolean): number {
    return 1 + (milestoneReached ? (MILESTONE_BONUS[newStreak] ?? 0) : 0);
}

function toDateString(timestampSeconds: number): string {
    return new Date(timestampSeconds * 1000).toISOString().slice(0, 10);
}

// ── State key helpers ─────────────────────────────────────────────────────────

const accountPrefix  = Buffer.from([1]);
const poolPrefix     = Buffer.from([2]);
const paramsPrefix   = Buffer.from([7]);
const gulaLogPrefix  = Buffer.from([100]);
const logCtrPrefix   = Buffer.from([101]);
const profilePrefix  = Buffer.from([102]);

export function KeyForAccount(addr: Uint8Array): Uint8Array {
    return JoinLenPrefix(accountPrefix, Buffer.from(addr));
}
export function KeyForFeeParams(): Uint8Array {
    return JoinLenPrefix(paramsPrefix, Buffer.from('/f/'));
}
export function KeyForFeePool(chainId: Long): Uint8Array {
    return JoinLenPrefix(poolPrefix, formatUint64(chainId));
}

/** Key for a single GulaLog record by numeric ID (big-endian for lex order). */
export function KeyForGulaLog(id: Long): Uint8Array {
    return JoinLenPrefix(gulaLogPrefix, formatUint64(id));
}
/** Prefix for range-scanning all GulaLog records. */
export function GulaLogRangePrefix(): Uint8Array {
    return JoinLenPrefix(gulaLogPrefix);
}
/** Key for the singleton LogCounter. */
export function KeyForLogCounter(): Uint8Array {
    return JoinLenPrefix(logCtrPrefix, Buffer.from('/lc/'));
}
/** Key for a UserProfile by 20-byte address. */
export function KeyForProfile(addr: Uint8Array): Uint8Array {
    return JoinLenPrefix(profilePrefix, Buffer.from(addr));
}
/** Prefix for range-scanning all UserProfiles. */
export function ProfileRangePrefix(): Uint8Array {
    return JoinLenPrefix(profilePrefix);
}

function formatUint64(u: Long): Buffer {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(u.toString()));
    return b;
}

// ── Plugin config ─────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const ContractConfig: any = {
    name: 'gula-log',
    id: 1,
    version: 1,
    supportedTransactions: ['send', 'gula_log'],
    transactionTypeUrls: [
        'type.googleapis.com/types.MessageSend',
        'type.googleapis.com/types.MessageGulaLog'
    ],
    eventTypeUrls: [],
    customStatePrefixes: [gulaLogPrefix, logCtrPrefix, profilePrefix],
    fileDescriptorProtos
};

// ── Contract class ────────────────────────────────────────────────────────────

export class Contract {
    Config: Config;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    FSMConfig: any;
    plugin: Plugin;
    fsmId: Long;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(config: Config, fsmConfig: any, plugin: Plugin, fsmId: Long) {
        this.Config = config;
        this.FSMConfig = fsmConfig;
        this.plugin = plugin;
        this.fsmId = fsmId;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars
    Genesis(_request: any): any { return {}; }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars
    BeginBlock(_request: any): any { return {}; }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars
    EndBlock(_request: any): any { return {}; }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    CheckMessageSend(msg: any): any {
        if (!msg.fromAddress || msg.fromAddress.length !== 20) return { error: ErrInvalidAddress() };
        if (!msg.toAddress   || msg.toAddress.length   !== 20) return { error: ErrInvalidAddress() };
        const amount = msg.amount as Long | number | undefined;
        if (!amount || (Long.isLong(amount) ? amount.isZero() : amount === 0))
            return { error: ErrInvalidAmount() };
        return { recipient: msg.toAddress, authorizedSigners: [msg.fromAddress] };
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    CheckMessageGulaLog(msg: any): any {
        // author_address must be exactly 20 bytes
        if (!msg.authorAddress || msg.authorAddress.length !== 20)
            return { error: ErrInvalidAddress() };

        // project: 1–64 chars
        if (!msg.project || msg.project.length === 0 || msg.project.length > MAX_PROJECT_LEN)
            return { error: { code: 100, module: 'gula_log', msg: 'project must be 1–64 characters' } };

        // message: 1–280 chars
        if (!msg.message || msg.message.length === 0 || msg.message.length > MAX_MESSAGE_LEN)
            return { error: { code: 101, module: 'gula_log', msg: 'message must be 1–280 characters' } };

        // timestamp: must be within drift window (use wall clock — CheckTx has no block time)
        const nowS = Math.floor(Date.now() / 1000);
        const ts   = Long.isLong(msg.timestamp) ? msg.timestamp.toNumber() : (msg.timestamp as number ?? 0);
        if (ts > nowS + MAX_FUTURE_DRIFT_S)
            return { error: { code: 102, module: 'gula_log', msg: 'timestamp too far in the future' } };
        if (ts < nowS - MAX_PAST_DRIFT_S)
            return { error: { code: 103, module: 'gula_log', msg: 'timestamp too old (>24h)' } };

        return { authorizedSigners: [msg.authorAddress] };
    }
}

// ── ContractAsync ─────────────────────────────────────────────────────────────

export class ContractAsync {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    static async CheckTx(contract: Contract, request: any): Promise<any> {
        // ── Fee validation (retained from base template) ──────────────────
        const [resp, err] = await contract.plugin.StateRead(contract, {
            keys: [{
                queryId: Long.fromNumber(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
                key: KeyForFeeParams()
            }]
        });
        if (err)          return { error: err };
        if (resp?.error)  return { error: resp.error };

        const feeParamsBytes = resp?.results?.[0]?.entries?.[0]?.value;
        if (feeParamsBytes?.length > 0) {
            const [minFees, uErr] = Unmarshal(feeParamsBytes, types.FeeParams);
            if (uErr) return { error: uErr };
            const txFee  = request.tx?.fee as Long | number | undefined;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const sendFee = (minFees as any)?.sendFee as Long | number | undefined;
            if (txFee !== undefined && sendFee !== undefined) {
                const txFeeN  = Long.isLong(txFee)  ? txFee.toNumber()  : txFee;
                const sFeeN   = Long.isLong(sendFee) ? sendFee.toNumber(): sendFee;
                if (txFeeN < sFeeN) return { error: ErrTxFeeBelowStateLimit() };
            }
        }

        // ── Message dispatch ──────────────────────────────────────────────
        const [msg, msgType, msgErr] = FromAny(request.tx?.msg);
        if (msgErr) return { error: msgErr };
        if (msg) {
            switch (msgType) {
                case 'MessageSend':    return contract.CheckMessageSend(msg);
                case 'MessageGulaLog': return contract.CheckMessageGulaLog(msg);
                default:               return { error: ErrInvalidMessageCast() };
            }
        }
        return { error: ErrInvalidMessageCast() };
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    static async DeliverTx(contract: Contract, request: any): Promise<any> {
        const [msg, msgType, err] = FromAny(request.tx?.msg);
        if (err) return { error: err };
        if (msg) {
            switch (msgType) {
                case 'MessageSend':
                    return ContractAsync.DeliverMessageSend(contract, msg, request.tx?.fee as Long);
                case 'MessageGulaLog':
                    return ContractAsync.DeliverMessageGulaLog(contract, msg);
                default:
                    return { error: ErrInvalidMessageCast() };
            }
        }
        return { error: ErrInvalidMessageCast() };
    }

    // ── DeliverMessageSend (retained from base template) ─────────────────
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    static async DeliverMessageSend(contract: Contract, msg: any, fee: Long | number | undefined): Promise<any> {
        const fromQueryId = Long.fromNumber(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));
        const toQueryId   = Long.fromNumber(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));
        const feeQueryId  = Long.fromNumber(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));
        const fromKey     = KeyForAccount(msg.fromAddress!);
        const toKey       = KeyForAccount(msg.toAddress!);
        const feePoolKey  = KeyForFeePool(Long.fromNumber(contract.Config.ChainId));

        const [response, readErr] = await contract.plugin.StateRead(contract, {
            keys: [
                { queryId: feeQueryId,  key: feePoolKey },
                { queryId: fromQueryId, key: fromKey },
                { queryId: toQueryId,   key: toKey }
            ]
        });
        if (readErr)       return { error: readErr };
        if (response?.error) return { error: response.error };

        let fromBytes: Uint8Array | null = null;
        let toBytes:   Uint8Array | null = null;
        let feePoolBytes: Uint8Array | null = null;
        for (const res of response?.results || []) {
            const qid = res.queryId as Long;
            if (qid.equals(fromQueryId))  fromBytes    = res.entries?.[0]?.value || null;
            else if (qid.equals(toQueryId))   toBytes  = res.entries?.[0]?.value || null;
            else if (qid.equals(feeQueryId)) feePoolBytes = res.entries?.[0]?.value || null;
        }

        const [fromRaw,    fromErr]    = Unmarshal(fromBytes    || new Uint8Array(), types.Account);
        if (fromErr)    return { error: fromErr };
        const [toRaw,      toErr]      = Unmarshal(toBytes      || new Uint8Array(), types.Account);
        if (toErr)      return { error: toErr };
        const [feePoolRaw, feePoolErr] = Unmarshal(feePoolBytes || new Uint8Array(), types.Pool);
        if (feePoolErr) return { error: feePoolErr };

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const from    = fromRaw    as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const to      = toRaw      as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const feePool = feePoolRaw as any;

        const msgAmount      = Long.isLong(msg.amount) ? msg.amount : Long.fromNumber((msg.amount as number) || 0);
        const feeAmount      = Long.isLong(fee)        ? fee        : Long.fromNumber((fee        as number) || 0);
        const amountToDeduct = msgAmount.add(feeAmount);
        const fromAmount     = Long.isLong(from?.amount) ? from.amount : Long.fromNumber((from?.amount as number) || 0);
        if (fromAmount.lessThan(amountToDeduct)) return { error: ErrInsufficientFunds() };

        const isSelf      = Buffer.from(fromKey).equals(Buffer.from(toKey));
        const toAccount   = isSelf ? from : to;
        const newFrom     = fromAmount.subtract(amountToDeduct);
        const toAmount    = Long.isLong(toAccount?.amount) ? toAccount.amount : Long.fromNumber((toAccount?.amount as number) || 0);
        const newTo       = toAmount.add(msgAmount);
        const poolAmount  = Long.isLong(feePool?.amount) ? feePool.amount : Long.fromNumber((feePool?.amount as number) || 0);
        const newPool     = poolAmount.add(feeAmount);

        const updatedFrom    = types.Account.create({ address: from?.address,    amount: newFrom });
        const updatedTo      = types.Account.create({ address: toAccount?.address, amount: newTo });
        const updatedPool    = types.Pool.create({ id: feePool?.id, amount: newPool });
        const newFromBytes   = types.Account.encode(updatedFrom).finish();
        const newToBytes     = types.Account.encode(updatedTo).finish();
        const newPoolBytes   = types.Pool.encode(updatedPool).finish();

        let writeResp: unknown, writeErr: IPluginError | null;
        if (newFrom.isZero()) {
            [writeResp, writeErr] = await contract.plugin.StateWrite(contract, {
                sets: [{ key: feePoolKey, value: newPoolBytes }, { key: toKey, value: newToBytes }],
                deletes: [{ key: fromKey }]
            });
        } else {
            [writeResp, writeErr] = await contract.plugin.StateWrite(contract, {
                sets: [
                    { key: feePoolKey, value: newPoolBytes },
                    { key: toKey,      value: newToBytes },
                    { key: fromKey,    value: newFromBytes }
                ]
            });
        }
        if (writeErr) return { error: writeErr };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if ((writeResp as any)?.error) return { error: (writeResp as any).error };
        return {};
    }

    // ── DeliverMessageGulaLog ─────────────────────────────────────────────
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    static async DeliverMessageGulaLog(contract: Contract, msg: any): Promise<any> {
        const counterQId = Long.fromNumber(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));
        const profileQId = Long.fromNumber(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));
        const counterKey = KeyForLogCounter();
        const profileKey = KeyForProfile(msg.authorAddress!);

        // ── 1. Batch-read LogCounter + UserProfile ────────────────────────
        const [readResp, readErr] = await contract.plugin.StateRead(contract, {
            keys: [
                { queryId: counterQId, key: counterKey },
                { queryId: profileQId, key: profileKey }
            ]
        });
        if (readErr)        return { error: readErr };
        if (readResp?.error) return { error: readResp.error };

        let counterBytes: Uint8Array | null = null;
        let profileBytes: Uint8Array | null = null;
        for (const res of readResp?.results || []) {
            const qid = res.queryId as Long;
            if (qid.equals(counterQId)) counterBytes = res.entries?.[0]?.value || null;
            if (qid.equals(profileQId)) profileBytes = res.entries?.[0]?.value || null;
        }

        // ── 2. Decode existing state ──────────────────────────────────────
        const [counterRaw, cErr] = Unmarshal(counterBytes || new Uint8Array(), types.LogCounter);
        if (cErr) return { error: cErr };
        const [profileRaw, pErr] = Unmarshal(profileBytes || new Uint8Array(), types.UserProfile);
        if (pErr) return { error: pErr };

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const counter = counterRaw as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const profile = profileRaw as any;

        // ── 3. Compute new ID ─────────────────────────────────────────────
        const prevCount = Long.isLong(counter?.count) ? counter.count : Long.fromNumber((counter?.count as number) || 0);
        const newId     = prevCount.add(Long.ONE);

        // ── 4. Compute streak & reputation ───────────────────────────────
        const ts      = Long.isLong(msg.timestamp) ? msg.timestamp.toNumber() : (msg.timestamp as number ?? 0);
        const logDate = toDateString(ts);

        const prevStreak = Long.isLong(profile?.streak) ? profile.streak.toNumber() : ((profile?.streak as number) || 0);
        const prevLastDate: string = profile?.lastLogDate || '';
        const prevRep    = Long.isLong(profile?.reputation) ? profile.reputation.toNumber() : ((profile?.reputation as number) || 0);
        const prevTotal  = Long.isLong(profile?.totalLogs)  ? profile.totalLogs.toNumber()  : ((profile?.totalLogs  as number) || 0);
        const prevBest   = Long.isLong(profile?.bestStreak) ? profile.bestStreak.toNumber() : ((profile?.bestStreak as number) || 0);

        const { newStreak, milestoneReached } = computeStreak(prevStreak, prevLastDate, logDate);
        const repDelta  = computeRepDelta(newStreak, milestoneReached);
        const nowMs     = Date.now();
        const createdAt = Long.isLong(profile?.createdAt) ? profile.createdAt.toNumber() : ((profile?.createdAt as number) || 0);

        // ── 5. Build state objects ────────────────────────────────────────
        const newRecord = types.GulaLog.create({
            id:            newId,
            authorAddress: msg.authorAddress,
            project:       msg.project,
            message:       msg.message,
            timestamp:     Long.fromNumber(ts),
            blockHeight:   Long.ZERO  // block height not available in DeliverTx directly
        });

        const newCounter = types.LogCounter.create({ count: newId });

        const newProfile = types.UserProfile.create({
            address:     msg.authorAddress,
            totalLogs:   Long.fromNumber(prevTotal + 1),
            streak:      Long.fromNumber(newStreak),
            bestStreak:  Long.fromNumber(Math.max(prevBest, newStreak)),
            reputation:  Long.fromNumber(prevRep + repDelta),
            streakTier:  tierFor(newStreak),
            lastLogDate: logDate,
            createdAt:   Long.fromNumber(createdAt || nowMs),
            updatedAt:   Long.fromNumber(nowMs)
        });

        // ── 6. Encode ─────────────────────────────────────────────────────
        const recordBytes  = types.GulaLog.encode(newRecord).finish();
        const counterBytes2 = types.LogCounter.encode(newCounter).finish();
        const profileBytes2 = types.UserProfile.encode(newProfile).finish();

        // ── 7. Atomic write ───────────────────────────────────────────────
        const [writeResp, writeErr] = await contract.plugin.StateWrite(contract, {
            sets: [
                { key: KeyForGulaLog(newId), value: recordBytes   },
                { key: counterKey,           value: counterBytes2 },
                { key: profileKey,           value: profileBytes2 }
            ]
        });
        if (writeErr) return { error: writeErr };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if ((writeResp as any)?.error) return { error: (writeResp as any).error };

        console.log(`[gula-log] DeliverTx: id=${newId} author=${Buffer.from(msg.authorAddress).toString('hex')} streak=${newStreak} tier=${tierFor(newStreak)} rep+${repDelta} milestone=${milestoneReached}`);
        return {};
    }
}
