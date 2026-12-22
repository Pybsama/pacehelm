# Host Adapter HTTP Example

Minimal, zero-cloud Node `http` server showing how a host application embeds `createPaceHelmHost` from `packages/core/host-adapter.ts` using only a local judge and loopback HTTP. The demo uses one fixed bot, thread and mock identity. Replace these with your host’s authenticated request context in a real application.

## What It Demonstrates

1. Initializing `createPaceHelmHost` with an in-memory `HarnessHostAdapter` and a local `ownEngineJudge` stub.
2. Mounting a host-owned `POST /turn` handler that calls `lifecycle.beforeUserTurn(...)`.
3. Mounting PaceHelm's built-in `routeHandler` to serve `/api/ext/session-lifecycle/*` (verified via `GET /api/ext/session-lifecycle/state`).
4. Binding to an ephemeral `127.0.0.1` port, verifying both endpoints end-to-end, closing the server, and removing the temporary data directory before exiting cleanly.

## Run

From the repository root after `pnpm install`, run the example (tested on Node.js 24.18.1).

```bash
node examples/host-adapter-http/demo.ts
```

The command prints one JSON summary. Look for `"ok":true`, `"judgeProvider":"own_harness"` and `"phase":"clarifying"`. It exits with a nonzero status if a check fails.
