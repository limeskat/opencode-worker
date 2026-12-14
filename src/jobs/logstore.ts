import fs from "node:fs";
import path from "node:path";
import type { LogSlice } from "../types.js";
import { utf8PrefixLength } from "../util/utf8.js";
import type { Redactor } from "../util/redact.js";

const MAX_LOGS = 50;

export class LogStore {
  readonly jobsDir: string;
  private readonly redactor: Redactor;

  constructor(jobsDir: string, redactor: Redactor) {
    this.jobsDir = jobsDir;
    this.redactor = redactor;
  }

  async write(jobId: string, text: string): Promise<string | null> {
    try {
      await fs.promises.mkdir(this.jobsDir, { recursive: true });
      const filePath = path.join(this.jobsDir, `${jobId}.log`);
      await fs.promises.writeFile(filePath, this.redactor.redact(text), "utf8");
      await this.prune();
      return filePath;
    } catch {
      return null;
    }
  }

  private async prune(): Promise<void> {
    try {
      const entries = await fs.promises.readdir(this.jobsDir, { withFileTypes: true });
      const logs: Array<{ filePath: string; mtimeMs: number }> = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
        const filePath = path.join(this.jobsDir, entry.name);
        try {
          const stat = await fs.promises.stat(filePath);
          logs.push({ filePath, mtimeMs: stat.mtimeMs });
        } catch {
          // ignore
        }
      }
      logs.sort((a, b) => b.mtimeMs - a.mtimeMs);
      await Promise.all(logs.slice(MAX_LOGS).map((entry) => fs.promises.unlink(entry.filePath).catch(() => undefined)));
    } catch {
      // Log pruning is best-effort.
    }
  }

  async readSlice(jobId: string, logPath: string, offset: number, limit: number): Promise<LogSlice> {
    const stat = await fs.promises.stat(logPath);
    const totalBytes = stat.size;
    const start = Math.min(offset, totalBytes);
    const length = Math.min(limit, totalBytes - start);
    if (length <= 0) {
      return {
        job_id: jobId,
        spilled: true,
        log_slice: "",
        offset,
        next_offset: start,
        total_bytes: totalBytes,
        has_more: false,
      };
    }
    const handle = await fs.promises.open(logPath, "r");
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      const sliced = buffer.subarray(0, bytesRead);
      const hasMoreBytes = start + bytesRead < totalBytes;

      // If the caller supplied an offset in the middle of a multi-byte
      // character, advance to the next character boundary.
      let skip = 0;
      while (skip < sliced.length && (sliced[skip]! & 0xc0) === 0x80) skip++;
      const content = sliced.subarray(skip);
      const prefixLength = utf8PrefixLength(content, hasMoreBytes);
      let nextOffset = start + skip + prefixLength;
      if (nextOffset <= start && hasMoreBytes) nextOffset = Math.min(totalBytes, start + bytesRead);
      return {
        job_id: jobId,
        spilled: true,
        log_slice: content.subarray(0, prefixLength).toString("utf8"),
        offset,
        next_offset: nextOffset,
        total_bytes: totalBytes,
        has_more: nextOffset < totalBytes,
      };
    } finally {
      await handle.close();
    }
  }

  storedSlice(jobId: string, output: string): LogSlice {
    const totalBytes = Buffer.byteLength(output, "utf8");
    return {
      job_id: jobId,
      spilled: false,
      log_slice: output,
      offset: 0,
      next_offset: totalBytes,
      total_bytes: totalBytes,
      has_more: false,
    };
  }
}
