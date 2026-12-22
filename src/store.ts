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
import { dirname } from "node:path";

let tempCounter = 0;

function ensureParent(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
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

/** Write JSON to a temp file, fsync it, then rename it over the target. */
export function writeJsonAtomic(path: string, value: unknown): void {
  ensureParent(path);
  tempCounter += 1;
  const tempPath = `${path}.${process.pid}.${tempCounter}.tmp`;
  const fd = openSync(tempPath, "w");
  try {
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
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

/** Read and parse a JSON file, returning null when the file does not exist. */
export function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Append one line to a file and fsync it before returning. */
export function appendLine(path: string, line: string): void {
  ensureParent(path);
  const fd = openSync(path, "a");
  try {
    writeSync(fd, `${line}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
