import type { Hash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";

/** Sequential positional writer that coalesces small writes into large ones. */
export class BufferedWriter {
  private readonly file: FileHandle;
  private readonly label: string;
  private readonly hash?: Hash;
  private readonly buffer: Buffer;
  private used = 0;
  private flushed = 0;

  constructor(file: FileHandle, label: string, capacity: number, hash?: Hash) {
    this.file = file;
    this.label = label;
    this.hash = hash;
    this.buffer = Buffer.allocUnsafe(capacity);
  }

  /** Logical end offset, including bytes still in the buffer. */
  get offset(): number {
    return this.flushed + this.used;
  }

  private async writeAll(data: Buffer): Promise<void> {
    for (let written = 0; written < data.length;) {
      const { bytesWritten } = await this.file.write(
        data,
        written,
        data.length - written,
        this.flushed + written
      );
      if (bytesWritten <= 0)
        throw new Error(`Could not write ZIP archive ${this.label}`);
      written += bytesWritten;
    }
    this.flushed += data.length;
  }

  async write(data: Buffer): Promise<void> {
    this.hash?.update(data);
    if (this.used + data.length > this.buffer.length) await this.flush();
    if (data.length >= this.buffer.length) {
      await this.writeAll(data);
    } else {
      data.copy(this.buffer, this.used);
      this.used += data.length;
    }
  }

  async flush(): Promise<void> {
    if (!this.used) return;
    await this.writeAll(this.buffer.subarray(0, this.used));
    this.used = 0;
  }
}
