import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { dirname, join } from "node:path";

const TAG_FILE = "night-tag";
const QUEUE_FILE = "queue.json";
const TAG_PATTERN = /^n\d{8}-\d{6}-[0-9a-f]{4}$/;

let tempCounter = 0;

function tagPath(stateDir: string): string {
  return join(stateDir, TAG_FILE);
}

function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some platforms cannot fsync a directory; the rename is still atomic.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writeTextAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  tempCounter += 1;
  const tempPath = `${path}.${process.pid}.${tempCounter}.tmp`;
  const fd = openSync(tempPath, "w");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(tempPath);
    throw error;
  }
  closeSync(fd);
  renameSync(tempPath, path);
  fsyncDirectory(dirname(path));
}

function formatTag(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const date = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const time = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const suffix = randomBytes(2).toString("hex");
  return `n${date}-${time}-${suffix}`;
}

/** Return the night tag stored in the state folder, or "" when there is none. */
export function nightTag(stateDir: string): string {
  const path = tagPath(stateDir);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  const tag = raw.trim();
  if (!TAG_PATTERN.test(tag)) {
    throw new Error(`Malformed night tag in ${path}`);
  }
  return tag;
}

/**
 * Create the night tag once for a fresh state folder.
 * A folder with queue.json but no tag belongs to an older night and stays untagged.
 */
export function ensureNightTag(stateDir: string, now: Date): string {
  const existing = nightTag(stateDir);
  if (existing !== "") return existing;
  if (existsSync(join(stateDir, QUEUE_FILE))) return "";
  const tag = formatTag(now);
  writeTextAtomic(tagPath(stateDir), `${tag}\n`);
  return tag;
}

/** Build the item branch name, including the night tag when there is one. */
export function itemBranch(itemId: string, tag: string): string {
  return tag === "" ? `night-shift/${itemId}` : `night-shift/${tag}/${itemId}`;
}

/** Build the per-item worktree folder name, including the night tag when there is one. */
export function itemWorktreeName(itemId: string, tag: string): string {
  return tag === "" ? itemId : `${tag}/${itemId}`;
}
