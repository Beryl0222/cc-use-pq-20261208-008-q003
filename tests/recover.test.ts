import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { serialize } from '../src/run/encode.js';
import { declareBoundaries } from '../src/run/declare.js';
import { recoverStream, type ByteSource } from '../src/run/recover.js';
import { parseBoundary } from '../src/protocol/boundary.js';
import { frameBytes } from '../src/wire/frames.js';
import { FileByteSource } from '../src/replay/filesource.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { begin, day, end, material, sample, scratch, wire } from './fixtures.js';

function events(id: string, observed: string, district = 'north', count = 2) {
  return [begin(id, count, observed, district),
    ...Array.from({ length: count }, (_, i) => sample(id, i + 1, { strip: id + '-band' + (i + 1) })),
    end(id, count)];
}

class MemorySource implements ByteSource {
  readonly maxRead: number;
  private largest = 0;
  private constructor(readonly bytes: Buffer, limit: number) {
    this.maxRead = limit;
  }
  get size(): number { return this.bytes.length; }
  get largestRead(): number { return this.largest; }
  static of(bytes: Uint8Array, limit = 4096): MemorySource {
    return new MemorySource(Buffer.from(bytes), limit);
  }
  async read(length: number, position: number): Promise<Uint8Array> {
    assert.ok(length <= this.maxRead, '读取分块超过驻留上限');
    this.largest = Math.max(this.largest, length);
    return this.bytes.subarray(position, Math.min(position + length, this.bytes.length));
  }
}

async function declarationFor(bytes: Uint8Array, chunk = 13): Promise<ReturnType<typeof parseBoundary>> {
  const directory = await mkdtemp(join(tmpdir(), 'ice-boundary-'));
  try {
    const path = await material(directory, 'source.ice', bytes);
    return await declareBoundaries(path, 'incoming', chunk);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('边界声明逐段对齐批次收尾并携带整文件与分段摘要', async () => {
  const bytes = wire([...events('a', day(1)), ...events('b', day(2))]);
  const declaration = await scratch(async directory => {
    const path = await material(directory, 'clean.ice', bytes);
    return declareBoundaries(path, 'incoming', 7);
  });
  assert.deepEqual(declaration.segments.map(segment => segment.batch), ['a', 'b']);
  assert.deepEqual([declaration.segments[0].from, declaration.segments.at(-1)!.to], [0, bytes.length]);
  assert.equal(declaration.hash, createHash('sha256').update(bytes).digest('hex'));
  const first = bytes.subarray(0, declaration.segments[0].to);
  assert.equal(declaration.segments[0].hash, createHash('sha256').update(first).digest('hex'));
  // 声明可被严格解析，字段缺失或分段不连续都被拒绝。
  assert.equal(parseBoundary(JSON.parse(JSON.stringify(declaration))).size, bytes.length);
  assert.throws(() => parseBoundary({ ...declaration, version: 2 }), /版本/);
  const gap = JSON.parse(JSON.stringify(declaration));
  gap.segments[1].from += 1;
  gap.segments[1].to += 1;
  assert.throws(() => parseBoundary(gap), /首尾相接/);
  const uncovered = JSON.parse(JSON.stringify(declaration));
  uncovered.segments.at(-1).to -= 1;
  assert.throws(() => parseBoundary(uncovered), /恰好覆盖/);
});

test('完整文件恢复为单个完整结果，无隔离和返传记录', async () => {
  const bytes = wire([...events('a', day(1)), ...events('b', day(2))]);
  const declaration = await declarationFor(bytes);
  const report = await recoverStream(MemorySource.of(bytes), declaration, 11);
  assert.equal(report.wholeIntact, true);
  assert.equal(report.quarantine.length, 0);
  assert.equal(report.retransmit.length, 0);
  assert.equal(report.undetermined.length, 0);
  assert.equal(report.unaccepted.length, 0);
  assert.deepEqual(report.runs.map(run => [run.role, run.batches]), [['prefix', ['a', 'b']]]);
  assert.deepEqual(report.receipts.map(r => r.batch), ['a', 'b']);
});

test('损坏中段被隔离，损坏前与新边界后是两个独立完整结果', async () => {
  const a = wire(events('alpha', day(1)));
  const b = wire(events('bravo', day(2)));
  const c = wire(events('charlie', day(3)));
  const clean = Buffer.concat([a, b, c]);
  const declaration = await declarationFor(clean);
  const damaged = Buffer.from(clean);
  // 在坏段载荷区放入一个校验完全正确、看起来可信的伪造帧。
  const decoy = frameBytes(Buffer.from(JSON.stringify(begin('forged', 1, day(9)))));
  decoy.copy(damaged, declaration.segments[1].from + 2);
  const report = await recoverStream(MemorySource.of(damaged, 64), declaration, 37);
  assert.equal(report.wholeIntact, false);
  assert.deepEqual(report.runs.map(run => [run.role, run.batches, run.receipts]), [
    ['prefix', ['alpha'], 1], ['suffix', ['charlie'], 1],
  ]);
  assert.deepEqual(report.receipts.map(r => r.batch), ['alpha', 'charlie']);
  assert.ok(!report.receipts.some(r => r.batch === 'forged' || r.batch === 'bravo'));
  const bad = declaration.segments[1];
  assert.deepEqual(report.quarantine, [{
    from: bad.from, to: bad.to, bytes: bad.to - bad.from, batch: 'bravo', reason: 'checksum-mismatch',
  }]);
  assert.deepEqual(report.retransmit, [{ from: bad.from, to: bad.to, bytes: bad.to - bad.from, batch: 'bravo' }]);
  assert.equal(report.unaccepted.length, 1);
  assert.equal(report.unaccepted[0].reason, 'open-at-quarantine');
  // 后缀收据保留整份源文件的绝对字节坐标。
  assert.deepEqual(report.receipts[1].byteRange, { from: bad.to, to: clean.length });
});

test('正文里像帧头的字节永远不会成为恢复边界', async () => {
  // 在一个合法批次的样本载荷里放入帧头样式字符串，它随帧通过校验，却不是边界。
  const id = 'marked';
  const marked = [
    begin(id, 1, day(1)),
    sample(id, 1, { strip: 'marked-band', note: 'look @12:deadbeef: inside payload' }),
    end(id, 1),
  ];
  const bytes = wire(marked);
  assert.ok(bytes.includes(Buffer.from('@12:deadbeef:')));
  const declaration = await declarationFor(bytes);
  const broken = Buffer.from(bytes);
  broken[broken.length - 2] ^= 0xff;
  const report = await recoverStream(MemorySource.of(broken, 13), declaration, 13);
  // 载荷中的伪帧头没有制造任何收据，唯一分段整段隔离，等待来源方返传。
  assert.equal(report.runs.length, 0);
  assert.equal(report.receipts.length, 0);
  assert.deepEqual(report.quarantine.map(q => [q.reason, q.from, q.to]), [
    ['checksum-mismatch', 0, bytes.length],
  ]);
  assert.deepEqual(report.retransmit.map(r => [r.from, r.to]), [[0, bytes.length]]);
});

test('损坏前后一度开放的批次不会被拼接成完整观测', async () => {
  const a = wire(events('alpha', day(1)));
  const b = wire(events('bravo', day(2)));
  const c = wire(events('charlie', day(3)));
  const clean = Buffer.concat([a, b, c]);
  const declaration = await declarationFor(clean);
  const damaged = Buffer.from(clean);
  // 破坏坏段开头的 begin 帧，制造无法确认归属的开放区间。
  damaged[declaration.segments[1].from + 3] ^= 0x01;
  const report = await recoverStream(MemorySource.of(damaged), declaration, 23);
  assert.deepEqual(report.runs.map(run => run.batches), [['alpha'], ['charlie']]);
  assert.equal(report.unaccepted.length, 1);
  assert.equal(report.quarantine[0].batch, 'bravo');
  assert.equal(report.receipts.length, 2);
});

test('截断文件区分无法判断归属区间与须返传范围，保留真实字节长度', async () => {
  const a = wire(events('alpha', day(1)));
  const b = wire(events('bravo', day(2)));
  const clean = Buffer.concat([a, b]);
  const declaration = await declarationFor(clean);
  const cut = a.length + 10;
  const truncated = clean.subarray(0, cut);
  const report = await recoverStream(MemorySource.of(truncated, 17), declaration, 17);
  const bad = declaration.segments[1];
  assert.deepEqual(report.undetermined, [{ from: bad.from, to: cut, bytes: 10, reason: 'file-short-of-declaration' }]);
  assert.deepEqual(report.quarantine.map(q => [q.reason, q.bytes, q.from, q.to]), [
    ['declared-short', bad.to - bad.from, bad.from, bad.to],
  ]);
  assert.deepEqual(report.retransmit.map(r => [r.from, r.to, r.bytes]), [[bad.from, bad.to, bad.to - bad.from]]);
  assert.equal(report.runs.length, 1);
  assert.deepEqual(report.runs[0].batches, ['alpha']);
  assert.equal(report.actualSize, cut);
  assert.equal(report.declaredSize, clean.length);
});

test('声明之外的尾随字节记入无法判断归属，不参与帧解析', async () => {
  const a = wire(events('alpha', day(1)));
  const declaration = await declarationFor(a);
  const trailing = Buffer.concat([a, Buffer.from('@9:00000000:garbage\n')]);
  const report = await recoverStream(MemorySource.of(trailing, 6), declaration, 6);
  assert.deepEqual(report.undetermined, [{
    from: a.length, to: trailing.length, bytes: trailing.length - a.length, reason: 'trailing-bytes',
  }]);
  assert.deepEqual(report.runs.map(run => run.batches), [['alpha']]);
});

test('不同读取宽度产生同一恢复结论和绝对坐标', async () => {
  const a = wire(events('alpha', day(1)));
  const b = wire(events('bravo', day(2)));
  const c = wire(events('charlie', day(3)));
  const clean = Buffer.concat([a, b, c]);
  const declaration = await declarationFor(clean);
  const damaged = Buffer.from(clean);
  damaged[declaration.segments[1].from + 5] ^= 0x55;
  const baseline = await recoverStream(MemorySource.of(damaged, 1024), declaration, 1024);
  for (const chunk of [1, 2, 7, 31, 127]) {
    const other = await recoverStream(MemorySource.of(damaged, chunk), declaration, chunk);
    assert.equal(JSON.stringify(other.runs), JSON.stringify(baseline.runs));
    assert.equal(JSON.stringify(other.quarantine), JSON.stringify(baseline.quarantine));
    assert.equal(JSON.stringify(other.receipts.map(r => r.byteRange)),
      JSON.stringify(baseline.receipts.map(r => r.byteRange)));
  }
});

test('声明边界落在批次中间时，开放批次整体记入未接纳和须返传，绝不拼接', async () => {
  const opened = frameBytes(Buffer.from(JSON.stringify(begin('split', 1, day(1)))));
  const lone = frameBytes(Buffer.from(JSON.stringify(sample('split', 1))));
  const all = Buffer.concat([opened, lone]);
  const declaration = parseBoundary({
    version: 1, name: 'incoming', size: all.length,
    hash: createHash('sha256').update(all).digest('hex'),
    segments: [
      { from: 0, to: opened.length, hash: createHash('sha256').update(opened).digest('hex'), batch: null },
      { from: opened.length, to: all.length, hash: createHash('sha256').update(lone).digest('hex'), batch: null },
    ],
  });
  const report = await recoverStream(MemorySource.of(all, 64), declaration, 64);
  assert.equal(report.receipts.length, 0);
  assert.deepEqual(report.runs, []);
  assert.equal(report.unaccepted.length, 1);
  assert.equal(report.unaccepted[0].batch, 'split');
  assert.equal(report.unaccepted[0].reason, 'open-at-quarantine');
  assert.deepEqual(report.unaccepted[0].byteRange, { from: 0, to: all.length });
  assert.deepEqual(report.retransmit.map(r => [r.from, r.to]), [[0, all.length]]);
});

test('32 MiB 坏段也只用分块大小的驻留内存，坏段报告保留真实字节长度', async () => {
  const a = wire(events('alpha', day(1)));
  const c = wire(events('charlie', day(3)));
  const gap = 32 * 1024 * 1024 + 17;
  const clean = Buffer.concat([a, Buffer.alloc(gap, 0x5a), c]);
  // 手工声明：中段是来源方单独交付并可校验的边界分段。
  const declaration = parseBoundary({
    version: 1, name: 'incoming', size: clean.length,
    hash: createHash('sha256').update(clean).digest('hex'),
    segments: [
      { from: 0, to: a.length, hash: createHash('sha256').update(a).digest('hex'), batch: 'alpha' },
      { from: a.length, to: a.length + gap, hash: createHash('sha256').update(clean.subarray(a.length, a.length + gap)).digest('hex'), batch: 'bulk' },
      { from: a.length + gap, to: clean.length, hash: createHash('sha256').update(c).digest('hex'), batch: 'charlie' },
    ],
  });
  const damaged = Buffer.from(clean);
  damaged[a.length + 1000] ^= 0x01;
  const source = MemorySource.of(damaged, 4096);
  const report = await recoverStream(source, declaration, 4096);
  assert.ok(source.largestRead <= 4096);
  assert.equal(report.quarantine[0].bytes, gap);
  assert.equal(report.quarantine[0].to - report.quarantine[0].from, gap);
  assert.deepEqual(report.runs.map(run => run.batches), [['alpha'], ['charlie']]);
  assert.deepEqual(report.retransmit[0], { from: a.length, to: a.length + gap, bytes: gap, batch: 'bulk' });
});

test('校验失败后只接受来源方声明的边界，篡改或自造边界均被拒绝', async () => {
  const a = wire(events('alpha', day(1)));
  const b = wire(events('bravo', day(2)));
  const clean = Buffer.concat([a, b]);
  const declaration = await declarationFor(clean);
  const damaged = Buffer.from(clean);
  damaged[a.length + 1] ^= 0x01;
  // 篡改声明摘要：边界不再可校验，整段无法恢复。
  const tampered = JSON.parse(JSON.stringify(declaration));
  tampered.segments[1].hash = '0'.repeat(64);
  const report = await recoverStream(MemorySource.of(damaged, 16), parseBoundary(tampered), 16);
  assert.equal(report.runs.length, 1);
  assert.equal(report.quarantine.length, 1);
  // 自造一个落在帧中间的偏移：即便字节恰好匹配也不能当作边界。
  const fake = JSON.parse(JSON.stringify(declaration));
  fake.size += 0;
  assert.throws(() => parseBoundary({
    ...fake, segments: [
      { from: 0, to: 3, hash: createHash('sha256').update(clean.subarray(0, 3)).digest('hex'), batch: null },
      ...fake.segments.map((s: { from: number; to: number }) => ({ ...s, from: s.from + 3, to: s.to + 3 })),
    ],
  }), /恰好覆盖/);
});

test('文件字节源同样按固定缓冲读取，端到端结果与内存源一致', async () => {
  await scratch(async directory => {
    const a = wire(events('alpha', day(1)));
    const b = wire(events('bravo', day(2)));
    const clean = Buffer.concat([a, b]);
    const cleanPath = await material(directory, 'clean.ice', clean);
    const declaration = await declareBoundaries(cleanPath, 'incoming', 5);
    const damaged = Buffer.from(clean);
    damaged[a.length + 4] ^= 0x0c;
    const damagedPath = await material(directory, 'damaged.ice', damaged);
    const source = await FileByteSource.open(damagedPath, 19);
    try {
      const report = await recoverStream(source, declaration, 19);
      assert.deepEqual(report.runs.map(run => run.batches), [['alpha']]);
      assert.equal(report.quarantine[0].batch, 'bravo');
      assert.equal(report.retransmit[0].bytes, b.length);
    } finally {
      await source.close();
    }
  });
});
