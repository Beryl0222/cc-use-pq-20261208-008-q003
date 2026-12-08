import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { demand } from '../protocol/events.js';
import { FrameReader } from '../wire/frames.js';
import { parseEvent } from '../protocol/events.js';
import { Ledger } from '../state/ledger.js';
import { maximumDeclaredSize, type BoundaryDeclaration, type BoundarySegment } from '../protocol/boundary.js';

// 在完整源文件上生成来源方边界声明。每个分段对齐到批次收尾边界，
// 逐段流式计算摘要，读入宽度有界，不缓存整份文件。
export async function declareBoundaries(path: string, name: string, chunk: number): Promise<BoundaryDeclaration> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    demand(stat.isFile(), 'file', 0, '需要普通观测文件');
    const size = stat.size;
    demand(size >= 1 && size <= maximumDeclaredSize, 'file', size, '源文件长度超出边界声明容量');
    const reader = new FrameReader();
    const ledger = new Ledger();
    const whole = createHash('sha256');
    const buffer = Buffer.alloc(chunk);
    let position = 0;
    let segmentStart = 0;
    let segmentHash = createHash('sha256');
    const segments: BoundarySegment[] = [];

    function closeSegment(to: number, batch: string | null) {
      demand(to > segmentStart, 'segments', to, '边界分段不能为空');
      segments.push({ from: segmentStart, to, hash: segmentHash.digest('hex'), batch });
      segmentStart = to;
      segmentHash = createHash('sha256');
    }

    // 分块内可能跨越多个批次收尾，按收尾绝对偏移切开，分别计入对应分段摘要。
    function feed(block: Uint8Array, base: number) {
      const cuts: { at: number; batch: string }[] = [];
      reader.push(block, frame => {
        const before = ledger.sequence;
        ledger.apply(parseEvent(frame));
        if (ledger.sequence !== before) {
          cuts.push({ at: frame.frame.to, batch: ledger.receipts[before].batch });
        }
      });
      let cursor = 0;
      for (const cut of cuts) {
        const stop = cut.at - base;
        segmentHash.update(block.subarray(cursor, stop));
        closeSegment(cut.at, cut.batch);
        cursor = stop;
      }
      segmentHash.update(block.subarray(cursor));
    }

    while (position < size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position);
      demand(bytesRead > 0, 'file', position, '源文件读取中途变短');
      const block = buffer.subarray(0, bytesRead);
      whole.update(block);
      feed(block, position);
      position += bytesRead;
    }
    reader.finish();
    ledger.finish(reader.position);
    if (segments.length) {
      demand(segmentStart === size, 'segments', size, '存在未对齐到批次收尾的尾部字节');
    } else {
      closeSegment(size, null);
    }
    demand(segments.at(-1)?.to === size, 'segments', size, '边界分段未覆盖整份文件');
    return { version: 1, name, size, hash: whole.digest('hex'), segments };
  } finally {
    await file.close();
  }
}
