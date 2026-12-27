import { execFile, execFileSync } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addWorktreeFromSeed, populateWorktree, worktreeSeedRoot, type SeedGit } from "./worktree-seeds.js";

// Test hosts may have no copy-on-write filesystem. A plain copy exercises the same steps.
const copyMode = constants.COPYFILE_FICLONE;
// Comparing raw bytes needs `git --attr-source`. Older versions always check out every file.
const [major, minor] = execFileSync("git", ["--version"], { encoding: "utf8" }).match(/(\d+)\.(\d+)/)!.slice(1).map(Number);
const supported = major! > 2 || (major === 2 && minor! >= 41);
const DAY = 24 * 60 * 60 * 1000;
let root: string;
let repo: string;
let seedRoot: string;
let commands: string[][];

const git: SeedGit = (args, cwd) => new Promise(resolve => {
  commands.push(args);
  execFile("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", cwd, ...args],
    { env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" } }, (error, stdout, stderr) =>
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

describe.skipIf(!supported)("worktree seeds", () => {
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

  it.each(["extra.txt", "ignored.txt"])("does not copy %s that a seed gained", async name => {
    await add("one");
    await fs.writeFile(path.join((await seeds())[0]!, name), "planted\n");
    expect((await add("two")).code).toBe(0);
    expect(await clean("two")).toBe("");
  });

  it("falls back to a full checkout when files cannot be cloned", async () => {
    // An invalid copy mode fails like a filesystem without copy-on-write.
    expect((await add("one", "main", { copyMode: 99 })).code).toBe(0);
    expect(await clean("one")).toBe("");
    expect(await read("one", "a.txt")).toBe("one\n");
  });

  it.each([".git", "dir with space/.git"])("does not copy a planted %s", async name => {
    await add("one");
    await fs.writeFile(path.join((await seeds())[0]!, name), "gitdir: /elsewhere\n");
    expect((await add("two")).code).toBe(0);
    expect(await ok(["symbolic-ref", "--short", "HEAD"], path.join(root, "two"))).toBe("task/two");
    expect(await clean("two")).toBe("");
    await expect(read("two", "dir with space/.git")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not copy files inside a submodule folder", async () => {
    await ok(["update-index", "--add", "--cacheinfo", `160000,${await ok(["rev-parse", "HEAD"])},module`]);
    await ok(["commit", "-qm", "submodule"]);
    await add("one");
    await fs.mkdir(path.join((await seeds())[0]!, "module"), { recursive: true });
    await fs.writeFile(path.join((await seeds())[0]!, "module", "planted.txt"), "planted\n");
    expect((await add("two")).code).toBe(0);
    expect(await fs.readdir(path.join(root, "two", "module"))).toEqual([]);
    expect(await clean("two")).toBe("");
  });

  it("restores files a seed lost or replaced with a folder or a link", async () => {
    await add("one");
    const [seed] = await seeds();
    await fs.rm(path.join(seed!, "a.txt"));
    await fs.rm(path.join(seed!, "run.sh"));
    await fs.mkdir(path.join(seed!, "run.sh"));
    await fs.rm(path.join(seed!, "dir with space"), { recursive: true });
    await fs.symlink("/etc", path.join(seed!, "dir with space"));
    await add("two");
    expect(await read("two", "a.txt")).toBe("one\n");
    expect(await read("two", "run.sh")).toBe("#!/bin/sh\n");
    expect(await read("two", "dir with space/b.txt")).toBe("two\n");
    expect(await clean("two")).toBe("");
  });

  it("repairs line endings that Git treats as equal", async () => {
    await fs.writeFile(path.join(repo, ".gitattributes"), "* text=auto\n*.bat text eol=crlf\n");
    await fs.writeFile(path.join(repo, "win.bat"), "echo\n");
    await ok(["add", "-A"]);
    await ok(["commit", "-qm", "attributes"]);
    await add("one");
    const [seed] = await seeds();
    await fs.writeFile(path.join(seed!, "run.sh"), "#!/bin/sh\r\n");
    await fs.writeFile(path.join(seed!, "win.bat"), "echo\n");
    await add("two");
    expect(await read("two", "run.sh")).toBe("#!/bin/sh\n");
    expect(await read("two", "win.bat")).toBe("echo\r\n");
    expect(await clean("two")).toBe("");
    expect(await seeds()).toEqual([seed]);
  });

  it("makes a new seed when only attributes changed", async () => {
    await fs.writeFile(path.join(repo, "dir with space", ".gitattributes"), "b.txt text eol=crlf\n");
    await ok(["add", "-A"]);
    await ok(["commit", "-qm", "crlf"]);
    await add("one");
    expect(await read("one", "dir with space/b.txt")).toBe("two\r\n");
    await fs.writeFile(path.join(repo, "dir with space", ".gitattributes"), "b.txt text eol=lf\n");
    await ok(["commit", "-qam", "lf"]);
    await add("two");
    expect(await read("two", "dir with space/b.txt")).toBe("two\n");
    expect(await seeds()).toHaveLength(2);
    await add("three", "main~1");
    expect(await read("three", "dir with space/b.txt")).toBe("two\r\n");
    expect(await seeds()).toHaveLength(2);
  });

  it("never copies from a seed when Git's output was cut", async () => {
    const cut: SeedGit = async (args, cwd) => ({ ...await git(args, cwd), stdoutTruncated: args[0] === "ls-files" });
    const target = path.join(root, "one");
    await ok(["worktree", "add", "-q", "--no-checkout", "--detach", target, "main"]);
    expect(await populateWorktree({ git: cut, worktree: target, seedRoot, copyMode })).toMatchObject({ seeded: false, result: { code: 0 } });
    expect(await clean("one")).toBe("");
  });

  it("removes a half-filled worktree when Git times out, and passes the error on", async () => {
    const target = path.join(root, "one");
    const timeout: SeedGit = async (args, cwd) => {
      if (args[0] === "reset") throw new Error("git timed out");
      return git(args, cwd);
    };
    await expect(addWorktreeFromSeed({ git: timeout, cwd: repo, seedRoot, copyMode, worktree: target,
      args: ["worktree", "add", "-b", "one", target, "main"] })).rejects.toThrow("git timed out");
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await ok(["worktree", "list", "--porcelain"])).not.toContain(target);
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

  it("does not use seeds when the repository converts line endings", async () => {
    await ok(["config", "core.autocrlf", "true"]);
    expect((await add("one")).code).toBe(0);
    expect(await read("one", "a.txt")).toBe("one\r\n");
    await expect(fs.readdir(seedRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
