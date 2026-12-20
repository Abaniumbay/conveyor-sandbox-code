// The `suppressions` check: a change may not add a lint, type or coverage suppression marker, and may
// not widen what coverage ignores or what the type-check skips. Markers are built at run time so that
// no committed line of this repository carries one.

import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ChangedLine, QualityCheck, Violation } from "../contract";

const MARKERS: { kind: string; text: string }[] = [
  { kind: "lint", text: ["es", "lint-disable"].join("") },
  { kind: "lint", text: ["#", " noqa"].join("") },
  { kind: "lint", text: ["#pragma", " warning", " disable"].join("") },
  { kind: "lint", text: ["//", " ignore:"].join("") },
  { kind: "type", text: ["@ts-", "ignore"].join("") },
  { kind: "type", text: ["@ts-", "expect-error"].join("") },
  { kind: "type", text: ["#", " type:", " ignore"].join("") },
  { kind: "coverage", text: ["#", " pragma:", " no", " cover"].join("") },
  { kind: "coverage", text: ["istanbul", " ignore"].join("") },
  { kind: "coverage", text: ["c8", " ignore"].join("") },
];

const BUNFIG = "bunfig.toml";
const TSCONFIG = "tsconfig.json";
const COVERAGE_SCRIPT = "scripts/check-changed-coverage.ts";
const IGNORE_KEYS = new Set(["test.coveragePathIgnorePatterns", "test.coverageSkipTestFiles"]);
const TSC = path.resolve(import.meta.dir, "../../../node_modules/.bin/tsc");

function git(root: string, args: string[]): string | undefined {
  const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return result.exitCode === 0 ? result.stdout.toString() : undefined;
}

function show(root: string, revision: string, file: string): string | undefined {
  return git(root, ["show", `${revision}:${file}`]);
}

/** The tracked paths of a revision, read NUL-delimited so that no path is C-quoted. */
function trackedFiles(root: string, revision: string): string[] {
  return (git(root, ["ls-tree", "-r", "-z", "--name-only", revision]) ?? "").split("\0").filter((file) => file !== "");
}

/** Extracts a revision's tree into a new directory inside `parent`. */
function extract(root: string, revision: string, parent: string, name: string): string | undefined {
  const archive = path.join(parent, `${name}.tar`);
  const directory = path.join(parent, name);
  mkdirSync(directory);
  if (git(root, ["archive", "--format=tar", "-o", archive, revision]) === undefined) return undefined;
  const untar = Bun.spawnSync(["tar", "-xf", archive, "-C", directory], { stdout: "pipe", stderr: "pipe" });
  return untar.exitCode === 0 ? directory : undefined;
}

interface IgnoreEntry {
  key: string;
  item: string;
  line: number;
}

interface Scanned {
  strings: string[];
  bare: string;
  depth: number;
}

/** Reads a TOML value fragment outside comments: its quoted strings, its bare text and its bracket depth change. */
function scanValue(raw: string): Scanned {
  const strings: string[] = [];
  let bare = "";
  let depth = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw.charAt(index);
    if (char === '"' || char === "'") {
      let end = index + 1;
      while (end < raw.length && raw.charAt(end) !== char) end += char === '"' && raw.charAt(end) === "\\" ? 2 : 1;
      strings.push(raw.slice(index + 1, end));
      index = end;
    } else if (char === "#") break;
    else if (char === "[") depth += 1;
    else if (char === "]") depth -= 1;
    else if (char !== "," && !/\s/.test(char)) bare += char;
  }
  return { strings, bare, depth };
}

/** The coverage ignore settings of bunfig.toml's [test] table: one entry per pattern, or per scalar other than false. */
function ignoreEntries(text: string | undefined): IgnoreEntry[] {
  const entries: IgnoreEntry[] = [];
  let table = "";
  let current: string | undefined;
  let depth = 0;
  const collect = (key: string | undefined, scanned: Scanned, line: number) => {
    if (key === undefined) return;
    for (const item of scanned.strings) entries.push({ key, item, line });
    if (scanned.strings.length === 0 && scanned.bare !== "" && scanned.bare !== "false") entries.push({ key, item: scanned.bare, line });
  };
  (text ?? "").split("\n").forEach((raw, index) => {
    const line = index + 1;
    if (depth > 0) {
      const scanned = scanValue(raw);
      collect(current, scanned, line);
      depth += scanned.depth;
      return;
    }
    const header = /^\s*\[\s*([^[\]]+?)\s*\]\s*(?:#.*)?$/.exec(raw);
    if (header) {
      table = (header[1] ?? "").replace(/["']/g, "");
      return;
    }
    const pair = /^\s*("[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=(.*)$/.exec(raw);
    if (!pair) return;
    const name = (pair[1] ?? "").replace(/^["']|["']$/g, "");
    const full = table === "" ? name : `${table}.${name}`;
    current = IGNORE_KEYS.has(full) ? full.slice("test.".length) : undefined;
    if (full === "test" && /^\s*\{/.test(pair[2] ?? "")) {
      for (const setting of (pair[2] ?? "").matchAll(/(coveragePathIgnorePatterns|coverageSkipTestFiles)["']?\s*=\s*(\[[^\]]*\]|[^,}]+)/g)) {
        collect(setting[1], scanValue(setting[2] ?? ""), line);
      }
      return;
    }
    const scanned = scanValue(pair[2] ?? "");
    collect(current, scanned, line);
    depth = Math.max(0, scanned.depth);
  });
  return entries;
}

function bunfigViolations(root: string, mergeBase: string): Violation[] {
  const before = new Set(ignoreEntries(show(root, mergeBase, BUNFIG)).map((entry) => `${entry.key}\0${entry.item}`));
  return ignoreEntries(show(root, "HEAD", BUNFIG))
    .filter((entry) => !before.has(`${entry.key}\0${entry.item}`))
    .map((entry) => ({ file: BUNFIG, line: entry.line, message: `Added ${entry.key} entry ${entry.item} to ${BUNFIG}, which widens the coverage ignore.` }));
}

// Runs inside an extracted revision, next to that revision's own copy of the script, so its imports resolve there.
const PROBE_RUNNER = 'import { probe } from "./check-changed-coverage.quality-probe.ts";\n'
  + 'const paths = (await Bun.stdin.text()).split("\\0").filter((file) => file !== "");\n'
  + "console.log(JSON.stringify(paths.map((file) => probe(file) === true)));\n";

/** Which of `paths` the revision's production-file filter counts, or undefined when it cannot be evaluated. */
async function evaluateFilter(root: string, tree: string, paths: string[]): Promise<boolean[] | undefined> {
  const scripts = path.join(tree, "scripts");
  await writeFile(path.join(scripts, "check-changed-coverage.quality-probe.ts"), `${await readFile(path.join(tree, COVERAGE_SCRIPT), "utf8")}\nexport { isProductionFile as probe };\n`);
  await writeFile(path.join(scripts, "quality-probe-runner.ts"), PROBE_RUNNER);
  if (existsSync(path.join(root, "node_modules")) && !existsSync(path.join(tree, "node_modules"))) symlinkSync(path.join(root, "node_modules"), path.join(tree, "node_modules"));
  const child = Bun.spawn([process.execPath, path.join(scripts, "quality-probe-runner.ts")], { cwd: tree, stdin: new Blob([paths.join("\0")]), stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(out);
    return Array.isArray(parsed) && parsed.length === paths.length ? (parsed as boolean[]) : undefined;
  } catch {
    return undefined;
  }
}

function probePaths(root: string, mergeBase: string): string[] {
  const paths = new Set([...trackedFiles(root, mergeBase), ...trackedFiles(root, "HEAD")]);
  const directories = ["", "src/", "src/db/", "src/core/", "src/web/", "src/web/app/", "lib/", "scripts/", "tests/", "test/", "src/a/b/"];
  const extensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".json"];
  for (const directory of directories) for (const extension of extensions) paths.add(`${directory}x${extension}`);
  return [...paths];
}

async function productionFilterViolations(root: string, mergeBase: string, work: string): Promise<Violation[]> {
  if (show(root, mergeBase, COVERAGE_SCRIPT) === undefined || show(root, "HEAD", COVERAGE_SCRIPT) === undefined) return [];
  const unevaluable = (revision: string): Violation[] => [{ file: COVERAGE_SCRIPT, message: `The production-file filter of the ${revision} revision cannot be evaluated, so the check cannot tell whether it excludes files it counted before.` }];
  const paths = probePaths(root, mergeBase);
  const beforeTree = extract(root, mergeBase, work, "filter-base");
  const afterTree = extract(root, "HEAD", work, "filter-head");
  const before = beforeTree === undefined ? undefined : await evaluateFilter(root, beforeTree, paths);
  if (before === undefined) return unevaluable("base");
  const after = afterTree === undefined ? undefined : await evaluateFilter(root, afterTree, paths);
  if (after === undefined) return unevaluable("head");
  const lost = paths.find((_file, index) => before[index] === true && after[index] !== true);
  return lost === undefined ? [] : [{ file: COVERAGE_SCRIPT, message: `The production-file filter now excludes files it counted before (for example ${lost}).` }];
}

/** The files `tsc` selects for a revision's tsconfig.json, or undefined when it cannot be read. */
function selectedFiles(tree: string): Set<string> | undefined {
  const result = Bun.spawnSync([TSC, "--showConfig", "-p", path.join(tree, TSCONFIG)], { cwd: tree, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) return undefined;
  try {
    const config = JSON.parse(result.stdout.toString()) as { files?: unknown };
    const files = Array.isArray(config.files) ? config.files.filter((file): file is string => typeof file === "string") : [];
    return new Set(files.map((file) => path.relative(tree, path.resolve(tree, file)).replaceAll("\\", "/")));
  } catch {
    return undefined;
  }
}

/** The head line that carries the narrowing: a changed include/exclude/files line, else any changed string entry, else the include key. */
function tsconfigLine(headText: string, changed: ChangedLine[]): number | undefined {
  const lines = changed.filter((line) => line.file === TSCONFIG);
  const keyed = lines.find((line) => /"exclude"/.test(line.text)) ?? lines.find((line) => /"(?:include|files)"/.test(line.text));
  const entry = lines.findLast((line) => /^\s*"[^"]*",?\s*$/.test(line.text));
  const found = keyed ?? entry ?? lines[0];
  if (found) return found.line;
  const index = headText.split("\n").findIndex((line) => /"include"/.test(line));
  return index === -1 ? undefined : index + 1;
}

function tsconfigViolations(root: string, mergeBase: string, work: string, changed: ChangedLine[]): Violation[] {
  const beforeText = show(root, mergeBase, TSCONFIG);
  const afterText = show(root, "HEAD", TSCONFIG);
  if (beforeText === undefined || afterText === undefined || beforeText === afterText) return [];
  const beforeTree = extract(root, mergeBase, work, "tsconfig-base");
  const afterTree = extract(root, "HEAD", work, "tsconfig-head");
  const before = beforeTree === undefined ? undefined : selectedFiles(beforeTree);
  if (before === undefined) return [];
  const after = afterTree === undefined ? undefined : selectedFiles(afterTree);
  const line = tsconfigLine(afterText, changed);
  const at = line === undefined ? {} : { line };
  if (after === undefined) return [{ file: TSCONFIG, ...at, message: `${TSCONFIG} can no longer be read, so type-checking may cover fewer files.` }];
  const existing = new Set(trackedFiles(root, "HEAD"));
  const lost = [...before].filter((file) => existing.has(file) && !after.has(file));
  if (lost.length === 0) return [];
  return [{ file: TSCONFIG, ...at, message: `Type-checking now covers fewer files (for example ${lost[0]}): an include was narrowed or an exclude was added.` }];
}

const check: QualityCheck = async ({ root, base, changedLines }) => {
  const violations: Violation[] = [];
  for (const { file, line, text } of changedLines) {
    for (const marker of MARKERS) {
      if (text.includes(marker.text)) violations.push({ file, line, message: `Added ${marker.kind} suppression "${marker.text}".` });
    }
  }
  const mergeBase = git(root, ["merge-base", base, "HEAD"])?.trim() || base;
  violations.push(...bunfigViolations(root, mergeBase));
  const work = await mkdtemp(path.join(tmpdir(), "quality-suppressions-"));
  try {
    violations.push(...await productionFilterViolations(root, mergeBase, work), ...tsconfigViolations(root, mergeBase, work, changedLines));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return {
    id: "suppressions",
    title: "Suppressions and widened excludes",
    status: violations.length === 0 ? "pass" : "fail",
    summary: violations.length === 0
      ? "No suppression marker added and no coverage or type-check exclude widened."
      : `${violations.length} added suppression${violations.length === 1 ? "" : "s"} or widened exclude${violations.length === 1 ? "" : "s"}.`,
    violations,
  };
};

export default check;
