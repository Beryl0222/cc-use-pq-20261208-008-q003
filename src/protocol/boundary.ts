import { demand, exact, integer, key, object } from './events.js';

// 来源方单独交付的恢复边界声明。边界只能来自这份可校验的声明，
// 正文中任何像帧头的字节都不构成边界。
export interface BoundarySegment {
  from: number;
  to: number;
  hash: string;
  batch: string | null;
}

export interface BoundaryDeclaration {
  version: 1;
  name: string;
  size: number;
  hash: string;
  segments: BoundarySegment[];
}

const digestPattern = /^[a-f0-9]{64}$/;
export const maximumDeclaredSize = 256 * 1024 * 1024;
export const maximumSegments = 1024;

function segment(value: unknown, index: number): BoundarySegment {
  const row = object(value, index, 'segment');
  exact(row, ['from', 'to', 'hash', 'batch'], index);
  const from = integer(row.from, 'from', index, 0, maximumDeclaredSize);
  const to = integer(row.to, 'to', index, from + 1, maximumDeclaredSize);
  const hash = row.hash;
  demand(typeof hash === 'string' && digestPattern.test(hash), 'hash', index, '分段摘要必须为小写 SHA-256');
  const batch = row.batch;
  if (batch !== null) key(batch, 'batch', index);
  return { from, to, hash, batch: batch as string | null };
}

export function parseBoundary(value: unknown): BoundaryDeclaration {
  const row = object(value, 0, 'boundary');
  exact(row, ['version', 'name', 'size', 'hash', 'segments'], 0);
  demand(row.version === 1, 'version', 0, '不支持的边界声明版本');
  const name = key(row.name, 'name', 0);
  const size = integer(row.size, 'size', 0, 1, maximumDeclaredSize);
  const wholeHash = row.hash;
  demand(typeof wholeHash === 'string' && digestPattern.test(wholeHash), 'hash', 0, '整文件摘要必须为小写 SHA-256');
  demand(Array.isArray(row.segments) && row.segments.length >= 1 && row.segments.length <= maximumSegments,
    'segments', 0, '边界分段数量须在 1 到 ' + maximumSegments + ' 之间');
  const segments = row.segments.map(segment);
  let cursor = 0;
  for (const part of segments) {
    demand(part.from === cursor, 'segments', part.from, '边界分段必须从 0 开始首尾相接');
    cursor = part.to;
  }
  demand(cursor === size, 'segments', size, '边界分段必须恰好覆盖声明的整份文件');
  return { version: 1, name, size, hash: wholeHash, segments };
}
