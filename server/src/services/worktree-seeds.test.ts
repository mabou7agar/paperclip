import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addWorktreeFromSeed, populateWorktree, worktreeSeedRoot, type SeedGit } from "./worktree-seeds.js";

// Test hosts may have no copy-on-write filesystem. A plain copy exercises the same steps.
const copyMode = constants.COPYFILE_FICLONE;
const DAY = 24 * 60 * 60 * 1000;
let root: string;
let repo: string;
let seedRoot: string;
let commands: string[][];

const git: SeedGit = (args, cwd) => new Promise(resolve => {
  commands.push(args);
  execFile("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", cwd, ...args], (error, stdout, stderr) =>
    resolve({ code: error ? Number(error.code) : 0, stdout, stderr }));
});
const ok = async (args: string[], cwd = repo) => {
  const result = await git(args, cwd);
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
};
const add = (name: string, ref = "main", options: { copyMode?: number } = {}) => addWorktreeFromSeed({ git, cwd: repo, seedRoot,
  copyMode: options.copyMode ?? copyMode, worktree: path.join(root, name), args: ["worktree", "add", "-b", `task/${name}`, path.join(root, name), ref] });
const seeds = async () => {
  const [key] = await fs.readdir(seedRoot);
  return (await fs.readdir(path.join(seedRoot, key!))).map(name => path.join(seedRoot, key!, name));
};
const clean = async (name: string) => (await ok(["status", "--porcelain", "--ignored"], path.join(root, name)));
const read = (name: string, file: string) => fs.readFile(path.join(root, name, file), "utf8");

beforeEach(async () => {
  commands = [];
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "worktree-seeds-")));
  repo = path.join(root, "repo");
  seedRoot = path.join(root, "seeds");
  await fs.mkdir(path.join(repo, "dir with space"), { recursive: true });
  await ok(["init", "-q", "-b", "main"]);
  await fs.writeFile(path.join(repo, "a.txt"), "one\n");
  await fs.writeFile(path.join(repo, "dir with space", "b.txt"), "two\n");
  await fs.writeFile(path.join(repo, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  await fs.writeFile(path.join(repo, ".gitignore"), "ignored.txt\n");
  await fs.symlink("a.txt", path.join(repo, "link"));
  await ok(["add", "-A"]);
  await ok(["commit", "-qm", "first"]);
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

describe("worktree seeds", () => {
  it("is off unless an absolute directory is configured", async () => {
    expect(worktreeSeedRoot({})).toBeNull();
    expect(worktreeSeedRoot({ PAPERCLIP_WORKTREE_SEED_DIR: "relative" })).toBeNull();
    expect(worktreeSeedRoot({ PAPERCLIP_WORKTREE_SEED_DIR: "/seeds/" })).toBe("/seeds");
    const target = path.join(root, "plain");
    const args = ["worktree", "add", "-b", "plain", target, "main"];
    commands = [];
    expect((await addWorktreeFromSeed({ git, args, cwd: repo, worktree: target, seedRoot: null })).code).toBe(0);
    expect(commands).toEqual([args]);
  });

  it("gives every task a clean, independent checkout from one seed", async () => {
    expect((await add("one")).code).toBe(0);
    const [seed] = await seeds();
    expect((await add("two")).code).toBe(0);
    expect(await seeds()).toEqual([seed]);
    for (const name of ["one", "two"]) {
      expect(await clean(name)).toBe("");
      expect(await read(name, "dir with space/b.txt")).toBe("two\n");
      expect(await fs.readlink(path.join(root, name, "link"))).toBe("a.txt");
      expect((await fs.stat(path.join(root, name, "run.sh"))).mode & 0o111).toBe(0o111);
      expect(await ok(["symbolic-ref", "--short", "HEAD"], path.join(root, name))).toBe(`task/${name}`);
    }
    await fs.writeFile(path.join(root, "one", "a.txt"), "changed\n");
    expect(await read("two", "a.txt")).toBe("one\n");
    expect(await fs.readFile(path.join(seed!, "a.txt"), "utf8")).toBe("one\n");
  });

  it("moves a seed copy to a commit that changed, added and removed files", async () => {
    await add("one");
    await fs.writeFile(path.join(repo, "a.txt"), "newer\n");
    await fs.writeFile(path.join(repo, "added.txt"), "added\n");
    await ok(["rm", "-q", "dir with space/b.txt"]);
    await ok(["add", "-A"]);
    await ok(["commit", "-qm", "second"]);
    await add("two");
    expect(await seeds()).toHaveLength(1);
    expect(await clean("two")).toBe("");
    expect(await read("two", "a.txt")).toBe("newer\n");
    expect(await read("two", "added.txt")).toBe("added\n");
    await expect(read("two", "dir with space/b.txt")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("repairs altered seed files, also when size and time look unchanged", async () => {
    await add("one");
    const file = path.join((await seeds())[0]!, "a.txt");
    const before = await fs.stat(file);
    await fs.writeFile(file, "bad\n");
    await fs.utimes(file, before.atime, before.mtime);
    await add("two");
    expect(await read("two", "a.txt")).toBe("one\n");
    expect(await clean("two")).toBe("");
  });

  it.each(["extra.txt", "ignored.txt"])("drops a seed that gained %s and still delivers a clean checkout", async name => {
    await add("one");
    await fs.writeFile(path.join((await seeds())[0]!, name), "planted\n");
    expect((await add("two")).code).toBe(0);
    expect(await clean("two")).toBe("");
    expect(await seeds()).toEqual([]);
  });

  it("falls back to a full checkout when files cannot be cloned", async () => {
    // An invalid copy mode fails like a filesystem without copy-on-write.
    expect((await add("one", "main", { copyMode: 99 })).code).toBe(0);
    expect(await clean("one")).toBe("");
    expect(await read("one", "a.txt")).toBe("one\n");
  });

  it("keeps the worktree's own Git link when a seed holds one", async () => {
    await add("one");
    await fs.writeFile(path.join((await seeds())[0]!, ".git"), "gitdir: /elsewhere\n");
    expect((await add("two")).code).toBe(0);
    expect(await ok(["symbolic-ref", "--short", "HEAD"], path.join(root, "two"))).toBe("task/two");
    expect(await clean("two")).toBe("");
  });

  it("reports a failed add unchanged and makes no seed", async () => {
    const result = await add("one", "missing-ref");
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/invalid reference|not a valid object name/);
    await expect(fs.stat(seedRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes the worktree when even the full checkout fails", async () => {
    const failing: SeedGit = async (args, cwd) => args[0] === "reset" ? { code: 128, stdout: "", stderr: "disk full" } : git(args, cwd);
    const target = path.join(root, "one");
    const result = await addWorktreeFromSeed({ git: failing, cwd: repo, seedRoot, copyMode, worktree: target,
      args: ["worktree", "add", "-b", "one", target, "main"] });
    expect(result).toMatchObject({ code: 128, stderr: "disk full" });
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("replaces a seed after a day and keeps only the newest two", async () => {
    const start = Date.now();
    for (const [index, name] of ["one", "two", "three"].entries()) {
      await ok(["worktree", "add", "-q", "--no-checkout", "--detach", path.join(root, name), "main"]);
      expect(await populateWorktree({ git, worktree: path.join(root, name), seedRoot, copyMode, now: start + index * (DAY + 1) }))
        .toMatchObject({ seeded: true });
    }
    expect((await seeds()).map(seed => Number(path.basename(seed).split("-")[0])).sort()).toEqual([start + DAY + 1, start + 2 * (DAY + 1)]);
  });

  it("builds one seed for tasks that start together", async () => {
    const results = await Promise.all(["one", "two", "three"].map(async name => {
      const target = path.join(root, name);
      await ok(["worktree", "add", "-q", "--no-checkout", "--detach", target, "main"]);
      return populateWorktree({ git, worktree: target, seedRoot, copyMode });
    }));
    expect(results.every(result => result.seeded)).toBe(true);
    expect(await seeds()).toHaveLength(1);
    for (const name of ["one", "two", "three"]) expect(await clean(name)).toBe("");
  });

  it("does not share seeds between different line-ending settings", async () => {
    await add("one");
    await ok(["config", "core.autocrlf", "true"]);
    await add("two");
    expect(await fs.readdir(seedRoot)).toHaveLength(2);
    expect(await read("two", "a.txt")).toBe("one\r\n");
  });
});
