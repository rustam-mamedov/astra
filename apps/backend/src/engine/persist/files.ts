/** Durable writes of the persister's local files. Synchronous: used by the io worker and the maintenance scripts. */
import { closeSync, fsyncSync, fstatSync, openSync, readSync, renameSync, writeFileSync } from "node:fs";

/** Appends `lines` and fsyncs. A line torn by an earlier failed write is ended first, so it cannot swallow ours. */
export function appendLines(path: string, lines: readonly string[]): void {
  const fd = openSync(path, "a+", 0o600);
  try {
    writeFileSync(fd, (endsMidLine(fd) ? "\n" : "") + lines.map((l) => `${l}\n`).join(""));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Replaces the file: a crash leaves either the old content or the new one. */
export function replaceFile(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

function endsMidLine(fd: number): boolean {
  const { size } = fstatSync(fd);
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  readSync(fd, last, 0, 1, size - 1);
  return last[0] !== 0x0a;
}
