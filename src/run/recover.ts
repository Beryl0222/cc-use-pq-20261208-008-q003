import { createHash } from 'node:crypto';
import { demand } from '../protocol/events.js';
import type { BoundaryDeclaration, BoundarySegment } from '../protocol/boundary.js';
import { FrameReader, maximumFrame } from '../wire/frames.js';
import { parseEvent } from '../protocol/events.js';
import { Ledger } from '../state/ledger.js';

// 抽象字节源：实现方每次至多返回一个固定大小的分块，
// 使 32 MiB 坏段也只需分块大小的驻留内存。
export interface ByteSource {
  readonly size: number;
  read(length: number, position: number): Promise<Uint8Array>;
}

export interface QuarantineRange {
  from: number;
  to: number;
  bytes: number;
  batch: string | null;
  reason: 'checksum-mismatch' | 'unparseable' | 'declared-short';
}

export interface UnacceptedBatch {
  batch: string | null;
  byteRange: { from: number; to: number };
  expected: number | null;
  received: number | null;
  reason: 'open-at-quarantine' | 'parse-failure';
}

export interface UndeterminedRange {
  from: number;
  to: number;
  bytes: number;
  reason: 'file-short-of-declaration' | 'trailing-bytes';
}

export interface RetransmitRange {
  from: number;
  to: number;
  bytes: number;
  batch: string | null;
}

export interface AcceptedRun {
  role: 'prefix' | 'middle' | 'suffix';
  from: number;
  to: number;
  receipts: number;
  batches: string[];
}

interface CheckedSegment extends BoundarySegment {
  verified: boolean;
  present: number;
}

export interface RecoveryReport {
  name: string;
  declaredSize: number;
  actualSize: number;
  wholeHash: string;
  declaredHash: string;
  wholeIntact: boolean;
  segments: { from: number; to: number; batch: string | null; verified: boolean; present: number }[];
  receipts: Ledger['receipts'];
  runs: AcceptedRun[];
  quarantine: QuarantineRange[];
  unaccepted: UnacceptedBatch[];
  undetermined: UndeterminedRange[];
  retransmit: RetransmitRange[];
}

type VerifyResult = { checked: CheckedSegment[]; wholeHash: string; actualSize: number; wholeIntact: boolean };

// 第一遍：只读一次源文件，流式同时计算整文件与每个声明分段的摘要，
// 绝不把任何分段整体装入内存。声明覆盖范围之外的尾随字节也要读入并记录，
// 但只计入整文件摘要，不归属任何分段。
async function verify(source: ByteSource, declaration: BoundaryDeclaration, chunk: number): Promise<VerifyResult> {
  const whole = createHash('sha256');
  const hashes = declaration.segments.map(() => createHash('sha256'));
  const present = declaration.segments.map(() => 0);
  let index = 0;
  let position = 0;
  while (position < source.size) {
    const segment = declaration.segments[Math.min(index, declaration.segments.length - 1)];
    const ceiling = index < declaration.segments.length ? segment.to : source.size;
    const want = Math.min(chunk, ceiling - position);
    const block = await source.read(Math.max(1, want), position);
    demand(block.length > 0, 'read', position, '源文件读取中途变短');
    demand(block.length <= chunk, 'read', position, '字节源返回分块超过读取上限');
    whole.update(block);
    if (index < declaration.segments.length) {
      hashes[index].update(block);
      present[index] += block.length;
    }
    position += block.length;
    if (index < declaration.segments.length && position === segment.to) index++;
  }
  const actualSize = position;
  const checked: CheckedSegment[] = declaration.segments.map((entry, i) => ({
    ...entry,
    present: present[i],
    verified: present[i] === entry.to - entry.from && hashes[i].digest('hex') === entry.hash,
  }));
  const wholeHash = whole.digest('hex');
  return { checked, wholeHash, actualSize, wholeIntact: actualSize === declaration.size && wholeHash === declaration.hash };
}

// 第二遍：只重读已验证分段。校验失败后的扫描只在声明边界恢复，
// 分段之间跳过的字节绝不参与帧解析，载荷内像帧头的字节也永远不会被当作边界。
async function rebuild(source: ByteSource, checked: CheckedSegment[], chunk: number,
  unaccepted: UnacceptedBatch[]): Promise<Ledger> {
  const ledger = new Ledger();
  let reader = new FrameReader(maximumFrame, 0);
  let boundary = true;

  function abandon(segment: CheckedSegment, reason: UnacceptedBatch['reason']) {
    const open = ledger.discardOpen(segment.to);
    unaccepted.push(open
      ? { batch: open.batch, byteRange: open.byteRange, expected: open.expected, received: open.received, reason }
      : { batch: segment.batch, byteRange: { from: segment.from, to: segment.to },
          expected: null, received: null, reason });
  }

  for (const segment of checked) {
    if (!segment.verified) {
      abandon(segment, 'open-at-quarantine');
      // 新读取器以声明边界为绝对坐标原点，跳过的坏字节不产生任何帧坐标。
      reader = new FrameReader(maximumFrame, segment.to);
      boundary = true;
      continue;
    }
    demand(boundary, 'boundary', segment.from, '声明边界不在帧边界上，不能在此恢复接收');
    let position = segment.from;
    try {
      while (position < segment.to) {
        const block = await source.read(Math.min(chunk, segment.to - position), position);
        demand(block.length > 0, 'read', position, '已验证分段读取中途变短');
        reader.push(block, frame => ledger.apply(parseEvent(frame)));
        position += block.length;
      }
      demand(reader.atBoundary(), 'boundary', segment.to, '已验证分段在帧中途结束，拒绝拼接');
    } catch (error) {
      // 失败可能由更早分段遗留的开放批次在本段触发，统一在本段边界放弃，绝不跨段拼接。
      abandon(segment, 'parse-failure');
      reader = new FrameReader(maximumFrame, segment.to);
      boundary = true;
      continue;
    }
    boundary = reader.atBoundary();
  }
  // 末尾若经历过放弃，读取器是为下一声明边界新建的，本身停在标记态；
  // 只有最后一段被完整接受时才需要收尾校验。
  if (checked.at(-1)?.verified) reader.finish();
  // 声明边界若落在批次中间，遗留的开放批次必须记为未接纳而不是与后续拼接。
  const dangling = ledger.discardOpen(source.size);
  if (dangling) {
    unaccepted.push({ batch: dangling.batch, byteRange: dangling.byteRange,
      expected: dangling.expected, received: dangling.received, reason: 'open-at-quarantine' });
  }
  return ledger;
}

// 按真正落账的收据归并彼此独立的完整结果段，损坏两侧不会拼接。
// 没有任何收据的已验证分段（如批次中途切开的残余）不冒充完整结果。
function collectRuns(ledger: Ledger): AcceptedRun[] {
  const groups: typeof ledger.receipts[] = [];
  let current: typeof ledger.receipts = [];
  let lastTo = -1;
  for (const receipt of ledger.receipts) {
    if (current.length && receipt.byteRange.from !== lastTo) {
      groups.push(current);
      current = [];
    }
    current.push(receipt);
    lastTo = receipt.byteRange.to;
  }
  if (current.length) groups.push(current);
  return groups.map((group, i) => {
    const from = group[0].byteRange.from;
    const to = group[group.length - 1].byteRange.to;
    return {
      role: groups.length === 1 ? 'prefix' : i === 0 ? 'prefix' : i === groups.length - 1 ? 'suffix' : 'middle',
      from, to, receipts: group.length, batches: [...new Set(group.map(receipt => receipt.batch))],
    };
  });
}

export async function recoverStream(source: ByteSource, declaration: BoundaryDeclaration, chunk: number):
  Promise<RecoveryReport> {
  demand(Number.isInteger(chunk) && chunk >= 1 && chunk <= 1024 * 1024, 'chunk', 0, '分块大小不合法');
  const { checked, wholeHash, actualSize, wholeIntact } = await verify(source, declaration, chunk);

  const quarantine: QuarantineRange[] = [];
  const undetermined: UndeterminedRange[] = [];
  const retransmit: RetransmitRange[] = [];
  for (const segment of checked) {
    const span = segment.to - segment.from;
    if (segment.present < span) {
      // 声明分段在当前文件中不完整：已到字节无法判断归属，剩余字节须返传。
      if (segment.present > 0) {
        undetermined.push({ from: segment.from, to: segment.from + segment.present,
          bytes: segment.present, reason: 'file-short-of-declaration' });
      }
      quarantine.push({ from: segment.from, to: segment.to, bytes: span, batch: segment.batch,
        reason: 'declared-short' });
      retransmit.push({ from: segment.from, to: segment.to, bytes: span, batch: segment.batch });
    } else if (!segment.verified) {
      // 真实字节长度按分段坐标给出，即使坏段长达 32 MiB 也不驻留内存。
      quarantine.push({ from: segment.from, to: segment.to, bytes: span, batch: segment.batch,
        reason: 'checksum-mismatch' });
      retransmit.push({ from: segment.from, to: segment.to, bytes: span, batch: segment.batch });
    }
  }
  if (actualSize > declaration.size) {
    undetermined.push({ from: declaration.size, to: actualSize, bytes: actualSize - declaration.size,
      reason: 'trailing-bytes' });
  }

  const unaccepted: UnacceptedBatch[] = [];
  const ledger = await rebuild(source, checked, chunk, unaccepted);
  // 解析失败或遗留开放批次的区间都必须可核对，并列入须返传范围。
  for (const record of unaccepted) {
    const { from, to } = record.byteRange;
    if (quarantine.some(row => row.from === from && row.to === to)) continue;
    const reason: QuarantineRange['reason'] = record.reason === 'parse-failure' ? 'unparseable' : 'checksum-mismatch';
    quarantine.push({ from, to, bytes: to - from, batch: record.batch, reason });
    retransmit.push({ from, to, bytes: to - from, batch: record.batch });
  }
  const runs = collectRuns(ledger);

  return {
    name: declaration.name,
    declaredSize: declaration.size,
    actualSize,
    wholeHash,
    declaredHash: declaration.hash,
    wholeIntact,
    segments: checked.map(({ from, to, batch, verified, present }) => ({ from, to, batch, verified, present })),
    receipts: ledger.receipts,
    runs,
    quarantine,
    unaccepted,
    undetermined,
    retransmit,
  };
}
