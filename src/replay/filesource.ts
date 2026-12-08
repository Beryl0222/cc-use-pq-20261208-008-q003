import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { demand } from '../protocol/events.js';
import type { ByteSource } from '../run/recover.js';

// 文件字节源：所有读取复用同一个固定大小缓冲，句柄顺序读取，
// 保证坏段再大也不会被整体装入内存。
export class FileByteSource implements ByteSource {
  private constructor(private readonly handle: FileHandle, readonly size: number,
    private readonly buffer: Buffer) {}

  static async open(path: string, chunk: number): Promise<FileByteSource> {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      demand(stat.isFile(), 'file', 0, '需要普通观测文件');
      return new FileByteSource(handle, stat.size, Buffer.alloc(chunk));
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async read(length: number, position: number): Promise<Uint8Array> {
    demand(length <= this.buffer.length, 'read', position, '读取长度超过驻留缓冲');
    const { bytesRead } = await this.handle.read(this.buffer, 0, length, position);
    return this.buffer.subarray(0, bytesRead);
  }

  async close(): Promise<void> {
    await this.handle.close();
  }
}
