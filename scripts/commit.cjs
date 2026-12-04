#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline/promises");
const { execFileSync, spawnSync } = require("node:child_process");
const YAML = require("yaml");

const UNRELEASED_DIR = ".changes/unreleased";
const BREAKING_KIND = "breaking changes";

/** changie kind (lowercased) -> conventional commit type */
const TYPE_MAP = {
  features: "feat",
  ["bug fixes"]: "fix",
  performance: "perf",
  refactors: "refactor",
  docs: "docs",
};

/**
 * @typedef {object} Fragment
 * @property {string} file
 * @property {string} kind
 * @property {string} body
 * @property {string} scope
 * @property {string} issue
 * @property {string} bodyExtended
 */

/** Errors caused by the user's state, printed without a stack trace. */
class UserError extends Error {}

/**
 * Reads a changie fragment. Custom fields may sit at the top level or under `custom`.
 * @param {string} file Path to the fragment, relative to the repo root.
 * @returns {Fragment}
 */
function loadFragment(file) {
  const data = YAML.parse(fs.readFileSync(file, "utf8")) ?? {};
  if (typeof data !== "object" || Array.isArray(data)) {
    throw new UserError(`${file} is not a changie fragment`);
  }
  const fields = { ...data, ...(data.custom ?? {}) };

  /** @param {string} key @returns {string} */
  const get = (key) => {
    const value = fields[key];
    return value == null ? "" : String(value).trim();
  };

  return {
    kind: get("kind"),
    body: get("body"),
    scope: get("Scope"),
    issue: get("Issue"),
    bodyExtended: get("BodyExtended"),
    file: file,
  };
}

function setIssueFromFragment(file, issue_number) {
  try {
    const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));

    if (doc.errors.length > 0) {
      console.error(
        `YAML parse errors in ${file}:`,
        doc.errors.map((e) => e.message),
      );
      return false;
    }

    if (!doc.hasIn(["custom", "Issue"])) {
      console.warn(`custom.Issue not found in ${file}, skipping`);
      return false;
    }

    doc.setIn(["custom", "Issue"], issue_number.toString());
    fs.writeFileSync(file, doc.toString());
    return true;
  } catch (err) {
    console.error(`Failed to update ${file}:`, err.message);
    return false;
  }
}

/**
 * Builds a Conventional Commit message from fragments.
 * Breaking fragments add `!` to the header and a `BREAKING CHANGE:` block.
 * @param {Fragment[]} fragments
 * @returns {string}
 */
function buildCommitMessage(fragments) {
  const isBreaking = (/** @type {Fragment} */ f) =>
    f.kind.toLowerCase() === BREAKING_KIND;
  const regular = fragments.filter((f) => !isBreaking(f));
  const breaking = fragments.filter(isBreaking);

  if (regular.length !== 1) {
    throw new UserError(
      `expected exactly one regular fragment, found ${regular.length}`,
    );
  }
  if (breaking.length > 1) {
    throw new UserError(
      `expected at most one breaking fragment, found ${breaking.length}`,
    );
  }

  const main = regular[0];
  const brk = breaking[0];

  if (!main.body)
    throw new UserError(`fragment for '${main.kind}' has an empty body`);
  if (brk && !brk.body)
    throw new UserError("breaking fragment has an empty body");

  const type = TYPE_MAP[main.kind.toLowerCase()] ?? main.kind.toLowerCase();
  const scope = main.scope ? `(${main.scope})` : "";
  const bang = brk ? "!" : "";

  const blocks = [`${type}${scope}${bang}: ${main.body}`];

  if (main.bodyExtended) blocks.push(main.bodyExtended);

  if (brk) {
    let block = `BREAKING CHANGE: ${brk.body}`;
    if (brk.bodyExtended) block += `\n\n${brk.bodyExtended}`;
    blocks.push(block);
    setIssueFromFragment(brk.file, main.issue);
  }

  const refs = [
    ...new Set(
      [main, brk]
        .flatMap((f) => String(f?.issue ?? "").split(","))
        .map((v) => v.trim().replace(/^#/, ""))
        .filter((v) => /^\d+$/.test(v) && v !== "0"),
    ),
  ];

  if (refs.length) blocks.push(`Refs: ${refs.map((n) => `#${n}`).join(", ")}`);

  return `${blocks.join("\n\n")}\n`;
}

/**
 * Runs a git command that returns its output.
 * @param {string[]} args
 * @returns {string}
 */
function gitOutput(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

/** Exits early when nothing is staged. */
function ensureStagedChanges() {
  const result = spawnSync("git", ["diff", "--cached", "--quiet"]);
  if (result.status === 0) throw new UserError("Nothing staged");
  if (result.status !== 1) throw new UserError("git diff --cached failed");
}

/** @returns {string} */
function gitUserName() {
  let name = "";
  try {
    name = gitOutput(["config", "user.name"]);
  } catch {
    // Handled below with a clearer message.
  }
  if (!name) throw new UserError("Set git user.name first");
  return name;
}

/**
 * Lists fragment file names currently in the unreleased directory.
 * @returns {Set<string>}
 */
function listFragments() {
  if (!fs.existsSync(UNRELEASED_DIR)) return new Set();
  return new Set(
    fs.readdirSync(UNRELEASED_DIR).filter((name) => /\.ya?ml$/.test(name)),
  );
}

/**
 * Runs changie with the terminal attached so its prompts work.
 * @param {string[]} args
 */
function changie(args) {
  const result = spawnSync("changie", args, { stdio: "inherit" });
  if (result.error)
    throw new UserError(`changie failed: ${result.error.message}`);
  if (result.status !== 0)
    throw new UserError(`changie exited with code ${result.status}`);
}

/** @returns {Promise<boolean>} */
async function askBreaking() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await rl.question("Breaking change? [y/N] ");
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * Returns fragment paths created since the snapshot, sorted.
 * @param {Set<string>} before
 * @returns {string[]}
 */
function newFragmentPaths(before) {
  return [...listFragments()]
    .filter((name) => !before.has(name))
    .sort()
    .map((name) => path.join(UNRELEASED_DIR, name));
}

async function main() {
  process.chdir(gitOutput(["rev-parse", "--show-toplevel"]));

  ensureStagedChanges();
  const author = gitUserName();
  const before = listFragments();

  changie(["new", "--custom", `Author=${author}`]);

  const [mainFile] = newFragmentPaths(before);
  if (!mainFile) throw new UserError("No changelog fragments were created");
  const { scope } = loadFragment(mainFile);

  if (await askBreaking()) {
    const args = [
      "new",
      "--kind",
      "Breaking Changes",
      "--custom",
      `Author=${author}`,
      "--custom",
      `Issue=0`,
    ];
    if (scope) args.push("--custom", `Scope=${scope}`);
    changie(args);
  }

  const created = newFragmentPaths(before);
  const message = buildCommitMessage(created.map(loadFragment));

  execFileSync("git", ["add", "--", ...created], { stdio: "inherit" });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "commit-"));
  const msgFile = path.join(tmpDir, "COMMIT_EDITMSG");
  try {
    fs.writeFileSync(msgFile, message);
    const result = spawnSync("git", ["commit", "-e", "-F", msgFile], {
      stdio: "inherit",
    });
    if (result.status !== 0) throw new UserError("Commit aborted");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof UserError ? `error: ${err.message}` : err);
    process.exit(1);
  });
}

module.exports = { buildCommitMessage, loadFragment };
