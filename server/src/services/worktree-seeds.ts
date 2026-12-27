import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { logger } from "../middleware/logger.js";

/** Absolute directory for shared starting copies. Unset turns the feature off.
 * It must be on the same copy-on-write filesystem as the task worktrees. */
export const WORKTREE_SEED_DIR_ENV = "PAPERCLIP_WORKTREE_SEED_DIR";
const SEED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SEEDS_KEPT = 2;
const STAGING_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const SEED_NAME = /^(\d{13})-([a-f0-9]{40}|[a-f0-9]{64})$/;

/** File lists must arrive whole. A runner must not cut output below this size. */
export const SEED_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

export type SeedGitResult = { code: number | null; stdout: string; stderr: string; stdoutTruncated?: boolean };
/** Runs Git and reports a non-zero exit in `code`. It may throw when Git cannot run. */
export type SeedGit = (args: string[], cwd: string) => Promise<SeedGitResult>;

const seedLocks = new Map<string, Promise<unknown>>();

async function withSeedLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = seedLocks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(work);
  const tail = current.catch(() => undefined);
  seedLocks.set(key, tail);
  try {
    return await current;
  } finally {
    if (seedLocks.get(key) === tail) seedLocks.delete(key);
  }
}

export function worktreeSeedRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env[WORKTREE_SEED_DIR_ENV]?.trim();
  return configured && path.isAbsolute(configured) ? path.resolve(configured) : null;
}

async function must(git: SeedGit, args: string[], cwd: string): Promise<string> {
  const result = await git(args, cwd);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || result.code}`);
  if (result.stdoutTruncated) throw new Error(`git ${args[0]} returned too much output`);
  return result.stdout;
}

const names = (output: string) => output.split("\0").filter(Boolean);

/** Seeds hold checked-out bytes, so repositories and checkout settings that can
 * produce different bytes for the same commit never share one. */
async function seedKey(git: SeedGit, worktree: string) {
  const common = (await must(git, ["rev-parse", "--path-format=absolute", "--git-common-dir"], worktree)).trim();
  // These change file bytes outside the commit, so a seed could not be verified.
  const converting = await git(["config", "--get-regexp", "^core\\.(autocrlf|eol|attributesfile|sparsecheckout)$"], worktree);
  if (converting.code !== 1) throw new Error("the repository converts files on checkout");
  if (await fs.stat(path.join(common, "info", "attributes")).then(stat => stat.size > 0, () => false)) {
    throw new Error("the repository has private file attributes");
  }
  const settings = await git(["config", "--get-regexp", "^(core\\.(symlinks|filemode)|filter\\.)"], worktree);
  if (settings.code !== 0 && settings.code !== 1) throw new Error("checkout settings are unreadable");
  return createHash("sha256").update(await fs.realpath(common)).update("\0").update(settings.stdout).digest("hex").slice(0, 32);
}

async function listSeeds(directory: string) {
  return (await fs.readdir(directory)).flatMap(name => {
    const match = SEED_NAME.exec(name);
    return match ? [{ path: path.join(directory, name), createdAt: Number(match[1]), commit: match[2]! }] : [];
  }).sort((left, right) => right.createdAt - left.createdAt);
}

/** Runs under the seed lock, so no copy in this process reads a removed seed. */
async function pruneSeeds(directory: string, now: number) {
  for (const seed of (await listSeeds(directory)).slice(SEEDS_KEPT)) await fs.rm(seed.path, { recursive: true, force: true });
  for (const name of await fs.readdir(directory)) {
    if (!name.startsWith(".staging-")) continue;
    const target = path.join(directory, name);
    const stat = await fs.lstat(target).catch(() => null);
    if (stat && now - stat.mtimeMs > STAGING_MAX_AGE_MS) await fs.rm(target, { recursive: true, force: true });
  }
}

/** Writes the tracked files of `commit` once. The rename publishes only a complete seed. */
async function createSeed(git: SeedGit, worktree: string, directory: string, commit: string, now: number) {
  const staging = path.join(directory, `.staging-${randomUUID()}`);
  try {
    await fs.mkdir(staging, { mode: 0o700 });
    await must(git, ["read-tree", commit], worktree);
    await must(git, ["checkout-index", "--all", "--force", `--prefix=${staging}/`], worktree);
    const seed = { path: path.join(directory, `${now}-${commit}`), createdAt: now, commit };
    await fs.rename(staging, seed.path);
    return seed;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

/** Attributes decide the bytes Git writes, so a seed fits only commits with the same ones. */
async function seedFits(git: SeedGit, worktree: string, seedCommit: string, commit: string) {
  const changed = await git(["diff", "--name-only", "--no-renames", "-z", seedCommit, commit, "--", ":(glob)**/.gitattributes"], worktree);
  return changed.code === 0 && !changed.stdoutTruncated && changed.stdout === "";
}

const COPIES_AT_ONCE = 16;

/** Copies only the paths in the index, never what else the seed may hold. A
 * missing or odd entry is left out, and Git writes that file itself. */
async function copyIndexedFiles(git: SeedGit, seed: string, worktree: string, copyMode: number) {
  const files: string[] = [];
  const directories = new Set<string>();
  for (const entry of names(await must(git, ["ls-files", "--stage", "-z"], worktree))) {
    const name = entry.slice(entry.indexOf("\t") + 1);
    if (entry.startsWith("160000 ")) directories.add(name);
    else files.push(name);
    const parent = path.posix.dirname(name);
    if (parent !== ".") directories.add(parent);
  }
  for (const directory of directories) await fs.mkdir(path.join(worktree, directory), { recursive: true });
  let next = 0;
  let failed = false;
  const copy = async () => {
    while (next < files.length && !failed) {
      const name = files[next++]!;
      const source = path.join(seed, name);
      const target = path.join(worktree, name);
      try {
        const stat = await fs.lstat(source).catch(() => null);
        if (stat?.isSymbolicLink()) await fs.symlink(await fs.readlink(source), target);
        else if (stat?.isFile()) await fs.copyFile(source, target, copyMode);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  // Every copy must have stopped before the caller cleans up.
  const results = await Promise.allSettled(Array.from({ length: COPIES_AT_ONCE }, copy));
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

const CONVERTING_ATTRIBUTES = ["eol", "crlf", "ident", "filter", "working-tree-encoding"];

/** A raw comparison cannot judge files that Git converts on checkout, so Git writes those itself. */
async function rewriteConvertedFiles(git: SeedGit, worktree: string) {
  const converted = new Set<string>();
  for (const attribute of CONVERTING_ATTRIBUTES) {
    for (const name of names(await must(git, ["ls-files", "-z", "--", ":/", `:(exclude,attr:!${attribute})`], worktree))) converted.add(name);
  }
  for (const name of converted) await fs.rm(path.join(worktree, name), { force: true });
  if (converted.size > 0) await must(git, ["reset", "--hard", "--quiet", "HEAD"], worktree);
}

async function removeCheckoutFiles(worktree: string) {
  for (const name of await fs.readdir(worktree)) {
    if (name !== ".git") await fs.rm(path.join(worktree, name), { recursive: true, force: true });
  }
}

/**
 * Fill a worktree made with `--no-checkout`. A shared seed supplies the files
 * as copy-on-write clones, and Git rewrites only what differs from the
 * worktree's commit. The new index holds no file stats, so Git compares the
 * raw bytes of every file, and only files of the seed's commit are copied: a
 * damaged or altered seed cannot reach a task. Any problem ends in Git's normal full
 * checkout.
 */
export async function populateWorktree(input: {
  git: SeedGit; worktree: string; seedRoot: string; now?: number; copyMode?: number;
}): Promise<{ result: SeedGitResult; seeded: boolean }> {
  const { git, worktree } = input;
  const now = input.now ?? Date.now();
  try {
    const commit = (await must(git, ["rev-parse", "--verify", "HEAD^{commit}"], worktree)).trim();
    const directory = path.join(input.seedRoot, await seedKey(git, worktree));
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await withSeedLock(directory, async () => {
      let seed: Awaited<ReturnType<typeof listSeeds>>[number] | undefined;
      for (const candidate of await listSeeds(directory)) {
        if (now - candidate.createdAt > SEED_MAX_AGE_MS || !await seedFits(git, worktree, candidate.commit, commit)) continue;
        seed = candidate;
        break;
      }
      if (!seed) {
        seed = await createSeed(git, worktree, directory, commit, now);
        await pruneSeeds(directory, now);
      }
      try {
        await must(git, ["read-tree", seed.commit], worktree);
        await copyIndexedFiles(git, seed.path, worktree, input.copyMode ?? constants.COPYFILE_FICLONE_FORCE);
        // Git normally ignores line-ending differences. Without attributes it compares raw bytes.
        const emptyTree = (await must(git, ["hash-object", "-t", "tree", os.devNull], worktree)).trim();
        // Exit 1 only reports files that differ. The reset below rewrites them.
        const refreshed = await git([`--attr-source=${emptyTree}`, "-c", "core.autocrlf=false", "update-index", "-q", "--refresh"], worktree);
        if (refreshed.code !== 0 && refreshed.code !== 1) throw new Error("the seed index could not be refreshed");
        await must(git, ["reset", "--hard", "--quiet", "HEAD"], worktree);
        await rewriteConvertedFiles(git, worktree);
        await must(git, ["diff-index", "--quiet", "HEAD", "--"], worktree);
      } catch (error) {
        // Never offer a seed again after it failed.
        await fs.rm(seed.path, { recursive: true, force: true });
        throw error;
      }
    });
    return { result: { code: 0, stdout: "", stderr: "" }, seeded: true };
  } catch (error) {
    logger.warn({ worktree, reason: error instanceof Error ? error.message : String(error) },
      "shared worktree seed not used; checking out every file");
    await removeCheckoutFiles(worktree);
    return { result: await git(["reset", "--hard", "--quiet", "HEAD"], worktree), seeded: false };
  }
}

/** A `git worktree add` that fills the new worktree from a shared seed. Without
 * a configured seed directory it runs the command unchanged. `git` must report
 * failures of the add itself the way its caller expects. */
export async function addWorktreeFromSeed(input: {
  git: SeedGit; args: string[]; cwd: string; worktree: string; seedRoot?: string | null; copyMode?: number;
}): Promise<SeedGitResult> {
  const seedRoot = input.seedRoot === undefined ? worktreeSeedRoot() : input.seedRoot;
  if (!seedRoot) return input.git(input.args, input.cwd);
  const position = input.args.indexOf("add") + 1;
  const added = await input.git([...input.args.slice(0, position), "--no-checkout", ...input.args.slice(position)], input.cwd);
  if (added.code !== 0) return added;
  // Git removes the worktree itself when its own checkout fails. A half-filled
  // one must not stay registered, or a later run could accept it.
  const discard = () => input.git(["worktree", "remove", "--force", input.worktree], input.cwd).catch(() => undefined);
  try {
    const { result } = await populateWorktree({ git: input.git, worktree: input.worktree, seedRoot, copyMode: input.copyMode });
    if (result.code === 0) return added;
    await discard();
    return result;
  } catch (error) {
    await discard();
    throw error;
  }
}
