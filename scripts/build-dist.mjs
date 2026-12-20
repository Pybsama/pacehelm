import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(ROOT, "dist");
const UI_SRC_LOCALES_DIR = path.join(ROOT, "packages", "react-ui", "locales");
const UI_DIST_LOCALES_DIR = path.join(DIST_DIR, "react-ui", "locales");
const LOCALE_NAMES = ["en", "zh-Hans", "zh-Hant"];

const TSC_BIN = path.join(
  ROOT,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "tsc.cmd" : "tsc",
);

const RELATIVE_SPECIFIER_PATTERNS = [
  /\b((?:from|import)\s+)(["'])(\.\.?\/[^"'\r\n]+)\2/g,
  /\b(import\s*\(\s*)(["'])(\.\.?\/[^"'\r\n]+)\2/g,
];

function isDistModuleFile(filePath) {
  return filePath.endsWith(".js") || filePath.endsWith(".d.ts");
}

function runTsc(tsconfigFile) {
  execFileSync(TSC_BIN, ["-p", tsconfigFile], {
    cwd: ROOT,
    stdio: "inherit",
  });
}

function listFilesRecursive(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function emitLocaleModules() {
  fs.mkdirSync(UI_DIST_LOCALES_DIR, { recursive: true });
  for (const locale of LOCALE_NAMES) {
    const srcJsonPath = path.join(UI_SRC_LOCALES_DIR, `${locale}.json`);
    const rawJson = fs.readFileSync(srcJsonPath, "utf8");
    const parsed = JSON.parse(rawJson);

    // Keep raw JSON copy alongside ESM wrapper and exact key-preserving declaration.
    fs.writeFileSync(path.join(UI_DIST_LOCALES_DIR, `${locale}.json`), rawJson, "utf8");
    fs.writeFileSync(
      path.join(UI_DIST_LOCALES_DIR, `${locale}.js`),
      `export default ${JSON.stringify(parsed, null, 2)};\n`,
      "utf8",
    );

    const keys = Object.keys(parsed);
    const props = keys.map((k) => `  readonly ${JSON.stringify(k)}: string;`).join("\n");
    const dts = `declare const pack: {\n${props}\n};\nexport default pack;\n`;
    fs.writeFileSync(path.join(UI_DIST_LOCALES_DIR, `${locale}.d.ts`), dts, "utf8");
  }
}

function hasModuleOrDtsTarget(basePath, isDts) {
  return fs.existsSync(`${basePath}.js`) || (isDts && fs.existsSync(`${basePath}.d.ts`));
}

function resolveRewrittenSpecifier(filePath, specifier) {
  if (specifier.endsWith(".json")) {
    return `${specifier.slice(0, -5)}.js`;
  }
  if (specifier.endsWith(".ts") || specifier.endsWith(".tsx")) {
    return specifier.replace(/\.(?:ts|tsx)$/, ".js");
  }
  if (specifier.endsWith(".js") || specifier.endsWith(".mjs") || specifier.endsWith(".cjs")) {
    return specifier;
  }
  const isDts = filePath.endsWith(".d.ts");
  const absTarget = path.resolve(path.dirname(filePath), specifier);
  if (hasModuleOrDtsTarget(absTarget, isDts)) {
    return `${specifier}.js`;
  }
  if (hasModuleOrDtsTarget(path.join(absTarget, "index"), isDts)) {
    return `${specifier}/index.js`;
  }
  return specifier;
}

function rewriteFileImports(filePath) {
  const before = fs.readFileSync(filePath, "utf8");
  let after = before;
  for (const pattern of RELATIVE_SPECIFIER_PATTERNS) {
    after = after.replace(pattern, (match, prefix, quote, specifier) => {
      const next = resolveRewrittenSpecifier(filePath, specifier);
      return next === specifier ? match : `${prefix}${quote}${next}${quote}`;
    });
  }
  if (after !== before) {
    fs.writeFileSync(filePath, after, "utf8");
  }
}

function rewriteDistImports() {
  for (const filePath of listFilesRecursive(DIST_DIR).filter(isDistModuleFile)) {
    rewriteFileImports(filePath);
  }
}

function checkSpecifierTarget(filePath, isDts, spec) {
  if (!spec.endsWith(".js")) {
    return `${path.relative(ROOT, filePath)} -> ${spec} (missing .js extension)`;
  }
  const target = path.resolve(path.dirname(filePath), spec);
  const dtsTarget = isDts ? target.replace(/\.js$/, ".d.ts") : target;
  if (!fs.existsSync(target) && !(isDts && fs.existsSync(dtsTarget))) {
    return `${path.relative(ROOT, filePath)} -> ${spec} (target not found)`;
  }
  return null;
}

function collectFileSpecifierIssues(filePath) {
  const isDts = filePath.endsWith(".d.ts");
  const content = fs.readFileSync(filePath, "utf8");
  const issues = [];
  for (const pattern of RELATIVE_SPECIFIER_PATTERNS) {
    for (const match of content.matchAll(pattern)) {
      const issue = checkSpecifierTarget(filePath, isDts, match[3]);
      if (issue !== null) {
        issues.push(issue);
      }
    }
  }
  return issues;
}

function verifyDistSpecifiers() {
  const issues = listFilesRecursive(DIST_DIR)
    .filter(isDistModuleFile)
    .flatMap(collectFileSpecifierIssues);
  if (issues.length > 0) {
    console.error("Invalid relative imports found in dist/:");
    for (const issue of issues) {
      console.error(`  - ${issue}`);
    }
    process.exit(1);
  }
}

function main() {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  // Compile UI first so server build writes NodeNext-canonical dist/shared/{js,d.ts} last.
  runTsc("tsconfig.build.ui.json");
  runTsc("tsconfig.build.server.json");
  emitLocaleModules();
  rewriteDistImports();
  verifyDistSpecifiers();

  const files = listFilesRecursive(DIST_DIR);
  console.log(`Built dist/ successfully (${files.length} files, all relative specifiers verified).`);
}

main();
