import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_NODE_MODULES = path.join(ROOT, "node_modules");
const TSC_BIN = path.join(
  REPO_NODE_MODULES,
  ".bin",
  process.platform === "win32" ? "tsc.cmd" : "tsc",
);

const REQUIRED_TAR_ENTRIES = [
  "package/package.json",
  "package/LICENSE",
  "package/README.md",
  "package/README.zh-CN.md",
  "package/dist/shared/index.js",
  "package/dist/shared/index.d.ts",
  "package/dist/core/index.js",
  "package/dist/core/index.d.ts",
  "package/dist/react-ui/index.js",
  "package/dist/react-ui/index.d.ts",
  "package/dist/react-ui/locales/en.js",
  "package/dist/react-ui/locales/en.json",
  "package/dist/react-ui/locales/en.d.ts",
  "package/dist/react-ui/locales/zh-Hans.js",
  "package/dist/react-ui/locales/zh-Hans.json",
  "package/dist/react-ui/locales/zh-Hans.d.ts",
  "package/dist/react-ui/locales/zh-Hant.js",
  "package/dist/react-ui/locales/zh-Hant.json",
  "package/dist/react-ui/locales/zh-Hant.d.ts",
];

const FORBIDDEN_TAR_PREFIXES = [
  "package/packages/",
  "package/tests/",
  "package/examples/",
  "package/cloud/",
  "package/scripts/",
  "package/.github/",
];

function linkDep(targetModulesDir, depName) {
  const src = path.join(REPO_NODE_MODULES, depName);
  if (!fs.existsSync(src)) {
    throw new Error(`Expected dev/runtime dependency in repo node_modules: ${depName}`);
  }
  const dest = path.join(targetModulesDir, depName);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.symlinkSync(src, dest, "dir");
}

function isAllZeroBlock(buf, offset) {
  for (let i = 0; i < 512; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function readTarString(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) {
    stop += 1;
  }
  return buf.subarray(start, stop).toString("utf8");
}

function readTarHeaderSize(header) {
  const raw = readTarString(header, 124, 136).trim();
  return raw ? Number.parseInt(raw, 8) || 0 : 0;
}

function parsePaxPath(payload) {
  for (const line of payload.split("\n")) {
    const spaceIdx = line.indexOf(" ");
    if (spaceIdx === -1) continue;
    const kv = line.slice(spaceIdx + 1).trimEnd();
    if (kv.startsWith("path=")) {
      return kv.slice(5);
    }
  }
  return undefined;
}

function trimTrailingNulls(str) {
  let end = str.length;
  while (end > 0 && str.codePointAt(end - 1) === 0) {
    end -= 1;
  }
  return str.slice(0, end);
}

function nextPendingLongName(typeFlag, payload, current) {
  if (typeFlag === "x") {
    return parsePaxPath(payload) ?? current;
  }
  if (typeFlag === "L") {
    return trimTrailingNulls(payload).trimEnd();
  }
  return undefined;
}

function resolveTarEntryName(header, pendingLongName) {
  if (pendingLongName) {
    return pendingLongName.replace(/^\.\//, "");
  }
  const name = readTarString(header, 0, 100);
  const prefix = readTarString(header, 345, 500);
  const combined = prefix ? `${prefix}/${name}` : name;
  return combined.replace(/^\.\//, "");
}

function isRegularFileType(typeFlag) {
  return typeFlag === "0" || typeFlag === "\0";
}

function assertNotLinkEntry(typeFlag, header, pendingLongName) {
  if (typeFlag !== "1" && typeFlag !== "2") return;
  const linkName = resolveTarEntryName(header, pendingLongName);
  throw new Error(`Tarball contains disallowed link entry (type ${typeFlag}): ${linkName}`);
}

function parseTarEntries(tgzPath) {
  const tarBuf = zlib.gunzipSync(fs.readFileSync(tgzPath));
  const entries = [];
  let offset = 0;
  let pendingLongName;

  while (offset + 512 <= tarBuf.length) {
    if (isAllZeroBlock(tarBuf, offset)) break;
    const header = tarBuf.subarray(offset, offset + 512);
    const size = readTarHeaderSize(header);
    const typeFlag = String.fromCodePoint(header[156]);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (typeFlag === "x" || typeFlag === "L") {
      const payload = tarBuf.subarray(dataStart, dataEnd).toString("utf8");
      pendingLongName = nextPendingLongName(typeFlag, payload, pendingLongName);
      continue;
    }

    assertNotLinkEntry(typeFlag, header, pendingLongName);
    const name = resolveTarEntryName(header, pendingLongName);
    pendingLongName = undefined;
    if (isRegularFileType(typeFlag)) {
      entries.push({ name, data: tarBuf.subarray(dataStart, dataEnd) });
    }
  }
  return entries;
}

function resolveStrippedDestPath(rootDest, entryName) {
  const segments = entryName.split("/").slice(1);
  if (segments.length === 0) return null;
  if (segments.includes("..")) {
    throw new Error(`Unsafe tarball entry path: ${entryName}`);
  }
  const rootResolved = path.resolve(rootDest);
  const destPath = path.resolve(rootResolved, ...segments);
  if (!destPath.startsWith(`${rootResolved}${path.sep}`)) {
    throw new Error(`Tarball entry escapes target directory: ${entryName}`);
  }
  return destPath;
}

function extractTarEntriesStripOne(tarEntries, destDir) {
  for (const { name, data } of tarEntries) {
    const destPath = resolveStrippedDestPath(destDir, name);
    if (!destPath) continue;
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, data);
  }
}

function assertAllowedTarEntry(entry) {
  if (FORBIDDEN_TAR_PREFIXES.some((prefix) => entry.startsWith(prefix))) {
    throw new Error(`Tarball contains forbidden path: ${entry}`);
  }
  if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !entry.endsWith(".d.ts")) {
    throw new Error(`Tarball contains raw TypeScript source file: ${entry}`);
  }
}

function verifyTarballContents(tarEntries) {
  const entries = tarEntries.map((entry) => entry.name);
  const entrySet = new Set(entries);

  for (const required of REQUIRED_TAR_ENTRIES) {
    if (!entrySet.has(required)) {
      throw new Error(`Tarball missing required entry: ${required}`);
    }
  }
  for (const entry of entries) {
    assertAllowedTarEntry(entry);
  }
  console.log(`Tarball manifest verified (${entries.length} files, 0 forbidden entries).`);
}

function isValidJsCliPath(candidate) {
  return (
    typeof candidate === "string" &&
    path.isAbsolute(candidate) &&
    (candidate.endsWith(".js") || candidate.endsWith(".cjs")) &&
    fs.existsSync(candidate)
  );
}

function resolvePackagerCli() {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.resolve(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    "/usr/share/nodejs/npm/bin/npm-cli.js",
    process.env.npm_execpath,
  ];
  for (const candidate of candidates) {
    if (isValidJsCliPath(candidate)) {
      return candidate;
    }
  }
  throw new Error("Could not locate an absolute npm/pnpm JavaScript CLI entrypoint.");
}

function printDiagnosticLines(header, lines) {
  console.error(header);
  for (const line of lines) {
    console.error(`  ${line}`);
  }
}

function handleStrictTscFailure(err, mode, pkgName) {
  const out = `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
  const pkgMarker = `node_modules/${pkgName}/`;
  const lines = out.split(/\r?\n/).map((line) => line.replaceAll("\\", "/"));
  const pkgDiagnostics = lines.filter((line) => line.includes(pkgMarker));
  const allTsErrors = lines.filter((line) => line.includes("error TS"));
  const nonThirdPartyTsErrors = allTsErrors.filter(
    (line) => line.includes(pkgMarker) || !line.includes("node_modules/"),
  );

  if (pkgDiagnostics.length > 0) {
    printDiagnosticLines(`Declaration diagnostics found in ${pkgMarker} (${mode}):`, pkgDiagnostics);
    process.exit(1);
  }
  if (nonThirdPartyTsErrors.length > 0) {
    printDiagnosticLines(`Non-third-party TypeScript diagnostics found (${mode}):`, nonThirdPartyTsErrors);
    process.exit(1);
  }
  if (allTsErrors.length === 0) {
    console.error(`Strict TypeScript check failed unexpectedly (${mode}) without TS diagnostics:\n${out}`);
    process.exit(1);
  }
  console.log(
    `TypeScript strict declaration check PASSED (${mode}, 0 diagnostics in ${pkgMarker}; ${allTsErrors.length} upstream third-party lib diagnostics ignored).`,
  );
}

function runTscCheck(consumerDir, mode, configObj, pkgName) {
  const tsconfigPath = path.join(consumerDir, `tsconfig.${mode}.json`);
  fs.writeFileSync(tsconfigPath, JSON.stringify(configObj, null, 2), "utf8");
  execFileSync(TSC_BIN, ["-p", tsconfigPath, "--noEmit"], {
    cwd: consumerDir,
    stdio: "inherit",
  });
  console.log(`TypeScript consumer check PASSED (${mode}, skipLibCheck=true).`);

  // Strict declaration check: assert zero diagnostics originating inside node_modules/<pkgName>/.
  const strictConfig = {
    ...configObj,
    compilerOptions: { ...configObj.compilerOptions, skipLibCheck: false },
  };
  const strictPath = path.join(consumerDir, `tsconfig.${mode}.strict.json`);
  fs.writeFileSync(strictPath, JSON.stringify(strictConfig, null, 2), "utf8");
  try {
    execFileSync(TSC_BIN, ["-p", strictPath, "--noEmit"], {
      cwd: consumerDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    console.log(`TypeScript strict declaration check PASSED (${mode}, skipLibCheck=false, 0 total diagnostics).`);
  } catch (err) {
    handleStrictTscFailure(err, mode, pkgName);
  }
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const pkgName = String(pkg.name);
  if (pkgName !== "@pacehelm/core") {
    throw new Error(`Expected package.json name "@pacehelm/core", got ${JSON.stringify(pkgName)}`);
  }
  if (!pkg.exports?.["."]) {
    throw new Error('Expected package.json exports["."] root entrypoint.');
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pacehelm-pack-smoke-"));
  try {
    const packedOut = execFileSync(
      process.execPath,
      [resolvePackagerCli(), "pack", "--pack-destination", tmpDir],
      {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const packedLine = packedOut.trim().split(/\r?\n/).at(-1)?.trim();
    if (!packedLine?.endsWith(".tgz")) {
      throw new Error(`Unexpected pack output: ${packedOut}`);
    }
    const tarballPath = path.isAbsolute(packedLine) ? packedLine : path.join(tmpDir, packedLine);
    const tarEntries = parseTarEntries(tarballPath);
    verifyTarballContents(tarEntries);

    const consumerDir = path.join(tmpDir, "consumer");
    const consumerModules = path.join(consumerDir, "node_modules");
    const pkgDest = path.join(consumerModules, ...pkgName.split("/"));
    fs.mkdirSync(pkgDest, { recursive: true });
    extractTarEntriesStripOne(tarEntries, pkgDest);

    for (const dep of ["zod", "react", "react-dom", "lucide-react", "@types"]) {
      linkDep(consumerModules, dep);
    }

    fs.writeFileSync(
      path.join(consumerDir, "package.json"),
      JSON.stringify({ name: "pacehelm-smoke-consumer", private: true, type: "module" }, null, 2),
      "utf8",
    );

    // 1. Native Node >= 22 ESM runtime import smoke test across all 4 public entrypoints (root + 3 subpaths).
    const runtimeScript = `
import assert from "node:assert/strict";
import {
  createPaceHelmHost as createRootHost,
  SessionLifecycleEngine as RootSessionLifecycleEngine,
} from ${JSON.stringify(pkgName)};
import {
  benchmarkRouting,
  DEFAULT_PACEHELM_POLICY,
  evaluateOptimalThinking,
  replayQuota,
} from ${JSON.stringify(`${pkgName}/shared`)};
import {
  createPaceHelmHost,
  PACEHELM_LIFECYCLE_EXT_ROUTES,
  SessionLifecycleEngine,
} from ${JSON.stringify(`${pkgName}/core`)};
import {
  ClarifyingBadge,
  normalizeLifecycleLocale,
  PaceHelmModelMenuRow,
  tLifecycle,
} from ${JSON.stringify(`${pkgName}/react-ui`)};

assert.equal(typeof createRootHost, "function");
assert.equal(createRootHost, createPaceHelmHost);
assert.equal(RootSessionLifecycleEngine, SessionLifecycleEngine);
assert.equal(typeof benchmarkRouting, "function");
assert.equal(typeof evaluateOptimalThinking, "function");
assert.equal(typeof replayQuota, "function");
assert.equal(DEFAULT_PACEHELM_POLICY.version, "pacehelm-default-v1");
assert.equal(typeof createPaceHelmHost, "function");
assert.equal(typeof SessionLifecycleEngine, "function");
assert.ok(Array.isArray(PACEHELM_LIFECYCLE_EXT_ROUTES) && PACEHELM_LIFECYCLE_EXT_ROUTES.length > 0);
assert.equal(typeof ClarifyingBadge, "function");
assert.equal(typeof PaceHelmModelMenuRow, "function");
assert.equal(normalizeLifecycleLocale("zh-TW"), "zh-Hant");
assert.equal(normalizeLifecycleLocale("zh-CN"), "zh-Hans");
assert.equal(normalizeLifecycleLocale("en-US"), "en");

for (const loc of ["en", "zh-Hans", "zh-Hant"]) {
  const label = tLifecycle("clarifying.badge", undefined, loc);
  assert.ok(typeof label === "string" && label.length > 0 && label !== "clarifying.badge", \`Missing locale text for \${loc}: \${label}\`);
}

console.log("ESM runtime smoke PASSED:", {
  en: tLifecycle("clarifying.badge", undefined, "en"),
  zhHans: tLifecycle("clarifying.badge", undefined, "zh-Hans"),
  zhHant: tLifecycle("clarifying.badge", undefined, "zh-Hant"),
});
`;
    const runtimeFile = path.join(consumerDir, "smoke-runtime.mjs");
    fs.writeFileSync(runtimeFile, runtimeScript, "utf8");
    execFileSync(process.execPath, [runtimeFile], { cwd: consumerDir, stdio: "inherit" });

    // 2. Consumer TypeScript check under both NodeNext and bundler moduleResolution across all 4 entrypoints.
    const tsCheckSource = `
import {
  createPaceHelmHost as createRootHost,
  type SessionLifecycleEngine as RootEngine,
} from ${JSON.stringify(pkgName)};
import type { HarnessHostAdapter, PaceHelmHostAdapter, RoutingTrial } from ${JSON.stringify(`${pkgName}/shared`)};
import { DEFAULT_PACEHELM_POLICY, evaluateOptimalThinking } from ${JSON.stringify(`${pkgName}/shared`)};
import { createPaceHelmHost, type SessionLifecycleEngine } from ${JSON.stringify(`${pkgName}/core`)};
import {
  ClarifyingBadge,
  PaceHelmModelMenuRow,
  tLifecycle,
  type LifecycleLocaleKey,
} from ${JSON.stringify(`${pkgName}/react-ui`)};

export type _AdapterCheck = HarnessHostAdapter;
export type _PaceHelmAdapterCheck = PaceHelmHostAdapter;
export type _EngineCheck = SessionLifecycleEngine;
export type _RootEngineCheck = RootEngine;
export type _LocaleKeyCheck = LifecycleLocaleKey;
export const _trial: RoutingTrial = { dataset: "smoke", correct: [true], selected: 0 };
export const _evalFn = evaluateOptimalThinking;
export const _policy = DEFAULT_PACEHELM_POLICY;
export const _rootHostFn = createRootHost;
export const _hostFn = createPaceHelmHost;
export const _label: string = tLifecycle("clarifying.badge", undefined, "en");
export const _badge = ClarifyingBadge;
export const _menuRow = PaceHelmModelMenuRow;
`;
    fs.writeFileSync(path.join(consumerDir, "smoke-types.tsx"), tsCheckSource, "utf8");

    runTscCheck(consumerDir, "nodenext", {
      compilerOptions: {
        target: "ES2023",
        lib: ["ES2023", "DOM"],
        module: "NodeNext",
        moduleResolution: "NodeNext",
        types: ["node"],
        jsx: "react-jsx",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      include: ["smoke-types.tsx"],
    }, pkgName);

    runTscCheck(consumerDir, "bundler", {
      compilerOptions: {
        target: "ES2022",
        lib: ["ES2024", "DOM"],
        module: "ESNext",
        moduleResolution: "bundler",
        types: ["node"],
        jsx: "react-jsx",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      include: ["smoke-types.tsx"],
    }, pkgName);

    console.log("pack:smoke PASSED all tarball, ESM runtime, NodeNext & bundler checks.");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
