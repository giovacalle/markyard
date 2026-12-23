// Fails on explicit `timeout` options in web test files. A raised `waitFor` / `vi.waitFor` /
// `find*` timeout hides a timing dependency instead of fixing it (see `CODING_STANDARDS.md`):
// the fix is fake timers or awaiting the state the assertion needs.
//
// Per `it(` / `test(` block it also fails on:
// - Wait budget: literal real-time waits (`settle(<N>)`, `setTimeout(<fn>, <N>)`, `timeout: <N>`)
//   adding up past 2000 ms, or `settle(` called more than once.
// - Remounts: `render(<App` twice, `render(` again after `unmount()`, or `render(` inside a `for` /
//   `while` loop. One mount per test: turn a loop over cases into `it.each`.
// A block runs from its start line to the line before the next code line indented at or left of
// it (prettier layout), and goes on past a line that closes one part and opens the next, such as
// `]) {` or `] as const)("name", () => {`. A marker on the line directly above the block's start line allows both.
//
// Usage: node scripts/check-test-timeouts.mjs [dir]
// Defaults to `<repo>/web/src`. Scans `*.test.[cm]?[jt]sx?` files only.
//
// What is flagged: any `timeout` object key in a test file, whatever its value (`timeout: 3000`,
// `timeout: DELAY + 500`, shorthand `{ timeout }`, quoted `"timeout":`). Flagging the key itself,
// not the call, also catches an options object shared through a constant
// (`const WAIT = { timeout: 3000 }; vi.waitFor(fn, WAIT)`): the constant's definition is reported.
//
// Allowlist: a line is accepted when the line directly above it is a comment of the form
// `// test-timeout-allowed: <reason>`. The reason is required. A marker not followed by a
// flagged line is itself reported, so stale markers do not pile up.
//
// Comment rule (same as check-csp-source.mjs): lines starting with `//` are skipped; block
// comments opened on a line starting with `/*` are skipped until `*/`.
//
// Known limits:
// - Computed keys (`{ [key]: 3000 }`) and options built at runtime are not caught (fail-open).
// - A positional timeout such as `it(name, fn, 5000)` is out of scope.
// - Any `timeout` key is flagged, including ones unrelated to `waitFor` / `find*` (fail-closed).
// - Block rules count only numeric literals, once each: waits in loops, through constants or
//   helpers, remounts through `cleanup()` without a second `<App`, or a render in a `forEach`
//   callback are not caught (fail-open).
// - A multi-line template string with a line left of `it(` ends the block early, and the arrow
//   form `setTimeout(() => r(), N)` is not counted (fail-open).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";

const TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/;
const TIMEOUT_KEY_RE = /(?<![\w$.])timeout\s*[:,}]|["'`]timeout["'`]\s*:/;
const MARKER_RE = /^\/\/\s*test-timeout-allowed:(.*)$/;
const MAX_WAIT_MS = 2000;
const TEST_BLOCK_RE = /^\s*(?:it|test)(?:\.[\w$]+)*\s*[(<]/;
const NEXT_PART_RE = /^\s*[\])}].*[[({]\s*$/;
const NUM = "(\\d[\\d_]*)";
const SETTLE_CALL_RE = /(?<![\w$.])settle\(/g;
const SETTLE_RE = new RegExp(`(?<![\\w$.])settle\\(\\s*${NUM}\\s*\\)`, "g");
const SET_TIMEOUT_RE = new RegExp(`(?<![\\w$.])setTimeout\\(\\s*[\\w$]+\\s*,\\s*${NUM}\\s*\\)`, "g");
const TIMEOUT_MS_RE = new RegExp(`(?<![\\w$.])timeout\\s*:\\s*${NUM}(?![\\w$.])`, "g");
const RENDER_APP_RE = /(?<![\w$.])render\(\s*<App\b/g;
const RENDER_RE = /(?<![\w$.])render\(/;
const LOOP_RE = /^\s*(?:for|while)\b.*\(/;
const UNMOUNT_RE = /(?<![\w$])unmount\(\)/;

const targetDir = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(import.meta.dirname, "../web/src");

let stats;
try {
  stats = statSync(targetDir);
} catch {
  console.error(`check-test-timeouts: directory not found: ${targetDir}`);
  process.exit(2);
}

if (!stats.isDirectory()) {
  console.error(`check-test-timeouts: not a directory: ${targetDir}`);
  process.exit(2);
}

const files = [];
for (const entry of readdirSync(targetDir, { recursive: true })) {
  if (typeof entry !== "string" || !TEST_FILE_RE.test(basename(entry))) continue;
  const fullPath = resolve(targetDir, entry);
  if (statSync(fullPath).isFile()) files.push(fullPath);
}
files.sort();

if (files.length === 0) {
  console.error(`check-test-timeouts: zero test files scanned in ${targetDir}`);
  process.exit(2);
}

const findings = [];
let allowed = 0;

/**
 * Splits a file into per-line code text with comments removed. A comment-only line yields `""`;
 * `markers[i]` is the marker reason on line `i` (`""` for a marker without a reason), else `null`.
 */
function stripComments(lines) {
  const code = [];
  const markers = [];
  let inBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    let text;
    let marker = null;
    if (inBlock) {
      const closeIdx = line.indexOf("*/");
      if (closeIdx !== -1) inBlock = false;
      text = closeIdx === -1 ? "" : line.slice(closeIdx + 2);
    } else if (trimmed.startsWith("//")) {
      const match = MARKER_RE.exec(trimmed);
      if (match) marker = match[1].trim();
      text = "";
    } else if (trimmed.startsWith("/*")) {
      const closeIdx = trimmed.indexOf("*/", 2);
      if (closeIdx === -1) inBlock = true;
      text = closeIdx === -1 ? "" : trimmed.slice(closeIdx + 2);
    } else {
      text = line;
    }
    code.push(text);
    markers.push(marker);
  }
  return { code, markers };
}

const indentOf = (line) => /^\s*/.exec(line)[0].length;
const sumMatches = (text, re) => {
  let total = 0;
  for (const match of text.matchAll(re)) total += Number(match[1].replaceAll("_", ""));
  return total;
};
const countMatches = (text, re) => [...text.matchAll(re)].length;

/** The line after the block that starts on line `start`. */
function blockEnd(code, start) {
  const startIndent = indentOf(code[start]);
  let end = start + 1;
  while (
    end < code.length &&
    (code[end].trim() === "" ||
      indentOf(code[end]) > startIndent ||
      (indentOf(code[end]) === startIndent && NEXT_PART_RE.test(code[end])))
  ) {
    end += 1;
  }
  return end;
}

/** Whether a loop between lines `from` and `to` calls `render(`. */
function rendersInLoop(code, from, to) {
  for (let i = from; i < to; i += 1) {
    if (LOOP_RE.test(code[i]) && RENDER_RE.test(code.slice(i, blockEnd(code, i)).join("\n"))) {
      return true;
    }
  }
  return false;
}

/** Returns, per `it(` / `test(` start line, the budget and remount findings of its block. */
function blockFindings(code) {
  const found = new Map();
  for (let i = 0; i < code.length; i += 1) {
    if (!TEST_BLOCK_RE.test(code[i])) continue;
    const end = blockEnd(code, i);
    const body = code.slice(i, end).join("\n");
    const messages = [];

    const waitMs =
      sumMatches(body, SETTLE_RE) + sumMatches(body, SET_TIMEOUT_RE) + sumMatches(body, TIMEOUT_MS_RE);
    const settles = countMatches(body, SETTLE_CALL_RE);
    if (waitMs > MAX_WAIT_MS) {
      messages.push(`test wait budget: ${waitMs} ms of real-time waits (max ${MAX_WAIT_MS} ms)`);
    }
    if (settles > 1) {
      messages.push(`test wait budget: calls settle( ${settles} times (max 1)`);
    }

    const unmountAt = body.search(UNMOUNT_RE);
    const rendersAfterUnmount = unmountAt !== -1 && RENDER_RE.test(body.slice(unmountAt));
    if (
      countMatches(body, RENDER_APP_RE) > 1 ||
      rendersAfterUnmount ||
      rendersInLoop(code, i + 1, end)
    ) {
      messages.push("test mounts more than once: split it, one mount per test");
    }

    if (messages.length > 0) found.set(i, messages);
  }
  return found;
}

for (const fullPath of files) {
  const where = (i) => `${relative(process.cwd(), fullPath)}:${i + 1}`;
  const lines = readFileSync(fullPath, "utf8").split(/\r?\n/);
  const { code, markers } = stripComments(lines);
  const blocks = blockFindings(code);
  const hasMarker = (i) => i >= 0 && i < markers.length && Boolean(markers[i]);

  for (let i = 0; i < lines.length; i += 1) {
    if (markers[i] === "") {
      findings.push(`${where(i)}: test-timeout-allowed marker without a reason`);
    }
    const messages = [...(blocks.get(i) ?? [])];
    if (TIMEOUT_KEY_RE.test(code[i])) messages.unshift(`explicit test timeout: ${lines[i].trim()}`);

    if (hasMarker(i - 1)) {
      if (messages.length > 0) {
        allowed += 1;
      } else {
        findings.push(`${where(i - 1)}: test-timeout-allowed marker with no timeout below`);
      }
    } else {
      for (const message of messages) findings.push(`${where(i)}: ${message}`);
    }
  }

  if (hasMarker(lines.length - 1)) {
    findings.push(`${where(lines.length - 1)}: test-timeout-allowed marker with no timeout below`);
  }
}

if (findings.length > 0) {
  for (const finding of findings) console.error(finding);
  console.error(
    "check-test-timeouts: fix the timing dependency in the test (fake timers, await the state it needs);" +
      " allowlist only with `// test-timeout-allowed: <reason>` on the line above",
  );
  process.exit(1);
}

console.log(
  `check-test-timeouts: ${files.length} test files scanned, no unlisted timeouts (${allowed} allowlisted)`,
);
