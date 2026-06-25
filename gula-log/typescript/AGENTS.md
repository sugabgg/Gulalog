# Gula Log — Agent / AI Context

This is a Canopy Network TypeScript plugin implementing a SocialFi
on-chain build-activity logging system.

## What was changed from the base template

| File | Change |
|------|--------|
| `proto/tx.proto` | Added `MessageGulaLog`, `GulaLog`, `LogCounter`, `UserProfile` |
| `src/contract/contract.ts` | Added `CheckMessageGulaLog`, `DeliverMessageGulaLog`, streak/rep engines, state keys (prefix 100-102), `ContractConfig` extended |
| `src/contract/plugin.ts` | Added `MessageGulaLog` to `FromAny()` |
| `src/contract/rpc.ts` | Replaced skeleton with full `/v1/query/feed`, `/v1/query/profile/:address`, `/v1/query/leaderboard` |
| `tutorial/src/rpc_test.ts` | Full integration test for `gula_log` tx flow |

## Do NOT modify

- `src/proto/` — generated from proto; run `npm run build:all` to regenerate
- `src/contract/error.ts` — base SDK error codes
- Base `DeliverMessageSend` logic in contract.ts — required for `send` tx compatibility

## Key facts

- State prefixes: 100 = GulaLog records, 101 = LogCounter, 102 = UserProfile
- Plugin RPC port: 50010 (configurable via `rpcAddress` in config)
- Canopy public RPC: 50002
- Canopy admin RPC: 50003
- Socket path: `/tmp/plugin/plugin.sock`
