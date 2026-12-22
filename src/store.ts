import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { dirname } from "node:path";
import { TextDecoder } from "node:util";

const TAIL_CHUNK_BYTES = 4096;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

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

function readAt(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = readSync(fd, buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset === length ? buffer : buffer.subarray(0, offset);
}

function findLastNewline(fd: number, size: number): number {
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - TAIL_CHUNK_BYTES);
    const chunk = readAt(fd, start, end - start);
    const index = chunk.lastIndexOf(0x0a);
    if (index !== -1) return start + index;
    end = start;
  }
  return -1;
}

function readTail(fd: number, start: number, size: number): Buffer {
  const chunks: Buffer[] = [];
  let position = start;
  while (position < size) {
    const length = Math.min(TAIL_CHUNK_BYTES, size - position);
    const chunk = readAt(fd, position, length);
    if (chunk.length === 0) break;
    chunks.push(chunk);
    position += chunk.length;
  }
  return Buffer.concat(chunks);
}

function isCompleteJson(bytes: Buffer): boolean {
  try {
    JSON.parse(utf8Decoder.decode(bytes));
    return true;
  } catch {
    return false;
  }
}

function repairTornTail(fd: number, size: number): void {
  if (size === 0) return;
  const lastByte = readAt(fd, size - 1, 1);
  if (lastByte.length === 0 || lastByte[0] === 0x0a) return;
  const newlineIndex = findLastNewline(fd, size);
  const keepBytes = newlineIndex === -1 ? 0 : newlineIndex + 1;
  const tail = readTail(fd, keepBytes, size);
  if (isCompleteJson(tail)) {
    writeSync(fd, "\n");
    return;
  }
  ftruncateSync(fd, keepBytes);
  fsyncSync(fd);
}

/** Append one line to a file and fsync it before returning. */
export function appendLine(path: string, line: string): void {
  ensureParent(path);
  const fd = openSync(path, "a+");
  try {
    repairTornTail(fd, fstatSync(fd).size);
    writeSync(fd, `${line}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
