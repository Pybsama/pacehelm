# Contributing to PaceHelm

Thank you for your interest in contributing to **PaceHelm**!

## Development Setup

Requirements:
- Node.js `>= 22` (runs native `.ts` files directly with `--experimental-strip-types` / built-in TS stripping)
- `pnpm@10.x`

```bash
pnpm install
pnpm check
```

`pnpm check` runs:
1. `oxlint --deny-warnings` across `cloud`, `packages`, `examples`, `scripts`, and `tests`
2. TypeScript checks (`tsconfig.server.json`, `tsconfig.ui.json`, and `@pacehelm/cloud`)
3. Vitest suites (`tests/shared`, `tests/core`, `tests/react-ui`, `tests/examples`, `cloud/test`)
4. Distribution build & tarball consumer smoke test (`pnpm build` and `pnpm pack:smoke`)
5. Zero-cloud standalone demo (`node examples/minimal-agent/demo.ts`)
6. Offline shared-quota replay (`node examples/minimal-agent/replay.ts`)
7. Trace benchmark pipeline smoke fixture (`node examples/trace-benchmark/run.ts`)

## Architectural Rules

- **`packages/shared/` must remain runtime-agnostic**: import only `zod` and sibling `packages/shared/` modules. Never import `node:*` or reference browser DOM globals (`window`, `document`).
- **Keep `erasableSyntaxOnly: true` compatible**: avoid TypeScript `enum`, `namespace`, or parameter properties so Node 22+ executes `.ts` modules directly without a build step.
- **No host-specific secrets or environment IDs**: keep `cloud/wrangler.example.jsonc` as a placeholder template and accept host-specific policies/endpoints via adapter injection (`createPaceHelmHost`, `defaultPolicy`).

## Pull Request Checklist

- [ ] Added or updated unit tests covering changed behavior.
- [ ] `pnpm check` passes locally with zero warnings or errors.
- [ ] Public APIs and wire contracts include concise doc comments.
