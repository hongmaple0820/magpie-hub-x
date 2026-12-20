import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

const MAX_CHUNK_BYTES = 512 * 1024;
const IGNORED_DIRS = new Set(["node_modules", ".git", ".magpie-uploads", "dist", "unpackage"]);

function runGit(cwd, args, { env = process.env } = {}) {
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });
}

export function isGitRepo(root) {
  try {
    const out = runGit(root, ["rev-parse", "--is-inside-work-tree"]).trim();
    return out === "true";
  } catch {
    return false;
  }
}

export function assertInsideRoot(root, relPath = ".") {
  if (typeof relPath !== "string" || relPath.includes("\0")) {
    throw new Error("Invalid path");
  }
  const absRoot = realpathSync(resolve(root));
  if (isAbsolute(relPath)) throw new Error("Absolute path not allowed");
  const candidate = resolve(absRoot, relPath);
  const rel = relative(absRoot, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("Path escapes workspace root");
  }
  if (existsSync(candidate)) {
    const realTarget = realpathSync(candidate);
    const realRel = relative(absRoot, realTarget);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      throw new Error("Symlink escapes workspace root");
    }
  }
  return { absRoot, target: candidate, relPath: rel.split(sep).join("/") || "." };
}

export function listTree(root, relDir = ".", { depth = 2, limit = 200 } = {}) {
  const { target, absRoot } = assertInsideRoot(root, relDir);
  const items = [];
  const walk = (dir, curDepth) => {
    if (items.length >= limit) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (items.length >= limit) break;
      if (IGNORED_DIRS.has(ent.name)) continue;
      const full = join(dir, ent.name);
      const rel = relative(absRoot, full).split(sep).join("/");
      if (ent.isDirectory()) {
        items.push({ path: rel, type: "dir" });
        if (curDepth < depth) walk(full, curDepth + 1);
      } else if (ent.isFile()) {
        let size = 0;
        try { size = statSync(full).size; } catch {}
        items.push({ path: rel, type: "file", size });
      }
    }
  };
  walk(target, 1);
  return { root: absRoot, isGit: isGitRepo(absRoot), items };
}

export function readFilePreview(root, relPath, maxBytes = 65536) {
  const { target, relPath: safeRel } = assertInsideRoot(root, relPath);
  const st = statSync(target);
  if (!st.isFile()) throw new Error("Not a regular file");
  const toRead = Math.min(st.size, maxBytes);
  const buf = Buffer.alloc(toRead);
  const fd = openSync(target, "r");
  try {
    readSync(fd, buf, 0, toRead, 0);
  } finally {
    closeSync(fd);
  }
  return {
    path: safeRel,
    size: st.size,
    truncated: st.size > maxBytes,
    content: buf.toString("utf8"),
  };
}

export function uploadChunk({ root, uploadId, filename, offset = 0, dataBase64, done = false }) {
  const absRoot = realpathSync(resolve(root));
  const safeName = String(filename || "upload.bin").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100);
  if (!safeName || safeName === "." || safeName === "..") throw new Error("Invalid upload filename");
  const chunk = Buffer.from(String(dataBase64 || ""), "base64");
  if (chunk.length > MAX_CHUNK_BYTES) throw new Error("Chunk exceeds 512 KiB limit");

  const destDir = join(absRoot, ".magpie-uploads");
  mkdirSync(destDir, { recursive: true });
  const tempFile = join(destDir, `${String(uploadId || "up").replace(/[^a-zA-Z0-9_-]/g, "_")}.part`);
  const finalFile = join(destDir, safeName);

  const curSize = existsSync(tempFile) ? statSync(tempFile).size : 0;
  if (offset !== curSize) {
    throw new Error(`Offset mismatch: expected ${curSize}, got ${offset}`);
  }
  const existing = curSize > 0 ? readFileSync(tempFile) : Buffer.alloc(0);
  writeFileSync(tempFile, Buffer.concat([existing, chunk]));
  const nextOffset = curSize + chunk.length;

  if (done) {
    const completed = readFileSync(tempFile);
    writeFileSync(finalFile, completed);
    rmSync(tempFile, { force: true });
    return {
      ok: true,
      done: true,
      path: `.magpie-uploads/${safeName}`,
      size: nextOffset,
    };
  }
  return { ok: true, done: false, nextOffset };
}

export function getGitDiff(root) {
  const absRoot = realpathSync(resolve(root));
  if (!isGitRepo(absRoot)) {
    return { isGit: false, diff: "", untracked: [] };
  }
  const diff = runGit(absRoot, ["diff", "HEAD"]).slice(0, 256 * 1024);
  const statusOut = runGit(absRoot, ["status", "--porcelain"]);
  const untracked = statusOut
    .split(/\r?\n/)
    .filter((l) => l.startsWith("?? "))
    .map((l) => l.slice(3).trim());
  return { isGit: true, diff, untracked };
}

export function listWorktrees(root) {
  const absRoot = realpathSync(resolve(root));
  if (!isGitRepo(absRoot)) return { isGit: false, worktrees: [] };
  const raw = runGit(absRoot, ["worktree", "list", "--porcelain"]);
  const blocks = raw.trim().split(/\r?\n\r?\n/).filter(Boolean);
  const worktrees = blocks.map((b) => {
    const out = {};
    for (const line of b.split(/\r?\n/)) {
      const idx = line.indexOf(" ");
      if (idx === -1) out[line] = true;
      else out[line.slice(0, idx)] = line.slice(idx + 1);
    }
    return out;
  });
  return { isGit: true, worktrees };
}

export function createWorktree(root, { branchName, targetDir }) {
  const absRoot = realpathSync(resolve(root));
  if (!isGitRepo(absRoot)) throw new Error("Workspace is not a Git repository");
  const safeBranch = String(branchName || "").trim();
  if (!/^[a-zA-Z0-9._/-]{1,80}$/.test(safeBranch) || safeBranch.includes("..")) {
    throw new Error("Invalid branch name");
  }
  const resolvedTarget = resolve(targetDir);
  mkdirSync(dirname(resolvedTarget), { recursive: true });
  runGit(absRoot, ["worktree", "add", "-b", safeBranch, resolvedTarget]);
  return { ok: true, branchName: safeBranch, path: resolvedTarget };
}

export function removeWorktree(root, targetDir) {
  const absRoot = realpathSync(resolve(root));
  if (!isGitRepo(absRoot)) throw new Error("Workspace is not a Git repository");
  runGit(absRoot, ["worktree", "remove", "--force", resolve(targetDir)]);
  return { ok: true };
}

/**
 * Zero-Pollution Hidden Git Ref Checkpoint:
 * Captures working tree (including untracked files) under refs/magpie-hub/checkpoints/<sessionId>/<seq>
 * using an isolated temporary GIT_INDEX_FILE so the user's .git/index and git log stay 100% untouched.
 */
export function createCheckpoint(root, { sessionId, seq }) {
  const absRoot = realpathSync(resolve(root));
  if (!isGitRepo(absRoot)) throw new Error("Workspace is not a Git repository");
  const safeSid = String(sessionId || "s").replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeSeq = Number(seq);
  if (!Number.isInteger(safeSeq) || safeSeq < 0) throw new Error("Invalid checkpoint seq");

  const tmpIdx = join(tmpdir(), `magpie-idx-${process.pid}-${Date.now()}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmpIdx };
  try {
    let hasHead = true;
    try {
      runGit(absRoot, ["rev-parse", "--verify", "HEAD"]);
    } catch {
      hasHead = false;
    }
    if (hasHead) {
      runGit(absRoot, ["read-tree", "HEAD"], { env });
    }
    runGit(absRoot, ["add", "-A"], { env });
    const treeSha = runGit(absRoot, ["write-tree"], { env }).trim();
    const commitArgs = ["commit-tree", treeSha, "-m", `magpie checkpoint ${safeSid}#${safeSeq}`];
    if (hasHead) {
      const headSha = runGit(absRoot, ["rev-parse", "HEAD"]).trim();
      commitArgs.push("-p", headSha);
    }
    const commitSha = runGit(absRoot, commitArgs, { env }).trim();
    const ref = `refs/magpie-hub/checkpoints/${safeSid}/${safeSeq}`;
    runGit(absRoot, ["update-ref", ref, commitSha]);
    return { ok: true, ref, commitSha, treeSha };
  } finally {
    rmSync(tmpIdx, { force: true });
  }
}

export function listCheckpoints(root, sessionId) {
  const absRoot = realpathSync(resolve(root));
  if (!isGitRepo(absRoot)) return [];
  const safeSid = String(sessionId || "s").replace(/[^a-zA-Z0-9._-]/g, "_");
  const prefix = `refs/magpie-hub/checkpoints/${safeSid}/`;
  try {
    const out = runGit(absRoot, ["for-each-ref", "--format=%(refname) %(objectname)", prefix]);
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [ref, commitSha] = line.split(" ");
        return { ref, seq: Number(ref.slice(prefix.length)), commitSha };
      })
      .sort((a, b) => a.seq - b.seq);
  } catch {
    return [];
  }
}

/**
 * Restore working tree files from a zero-pollution hidden checkpoint ref
 * without moving HEAD or polluting git log.
 */
export function restoreCheckpoint(root, { sessionId, seq, ref: explicitRef } = {}) {
  const absRoot = realpathSync(resolve(root));
  if (!isGitRepo(absRoot)) throw new Error("Workspace is not a Git repository");
  const safeSid = String(sessionId || "s").replace(/[^a-zA-Z0-9._-]/g, "_");
  let targetRef = "";
  if (typeof explicitRef === "string" && explicitRef.startsWith("refs/magpie-hub/checkpoints/")) {
    targetRef = explicitRef.trim();
  } else {
    const safeSeq = Number(seq);
    if (!Number.isInteger(safeSeq) || safeSeq < 0) throw new Error("Invalid checkpoint seq");
    targetRef = `refs/magpie-hub/checkpoints/${safeSid}/${safeSeq}`;
  }
  if (!/^refs\/magpie-hub\/checkpoints\/[a-zA-Z0-9._-]+\/\d+$/.test(targetRef)) {
    throw new Error("Invalid checkpoint ref");
  }
  const commitSha = runGit(absRoot, ["rev-parse", "--verify", targetRef]).trim();
  runGit(absRoot, ["checkout", commitSha, "--", "."]);
  return { ok: true, ref: targetRef, commitSha };
}
