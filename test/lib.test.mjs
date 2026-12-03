import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareVersion, versionAtLeast } from '../src/lib/version.mjs';
import { mergeIntervals, clipIntervals, gapIntervals, coveredLength } from '../src/lib/intervals.mjs';
import { normalizeTelemetry, encodeTelemetry } from '../src/lib/wire-codec.mjs';
import { sha256HexOfText } from '../src/lib/util.mjs';

test('版本号按数字段比较而非字典序', () => {
  assert.equal(compareVersion('4.10', '4.9'), 1);
  assert.equal(compareVersion('2.7.1', '2.7'), 1);
  assert.equal(compareVersion('1.0.0', '1.0'), 0);
  assert.ok(versionAtLeast('4.1', '4.0'));
  assert.ok(!versionAtLeast('2.5', '2.6'));
});

test('区间合并、裁剪与缺口均为左闭右开', () => {
  assert.deepEqual(mergeIntervals([[1, 3], [3, 5], [8, 9]]), [[1, 5], [8, 9]]);
  assert.deepEqual(clipIntervals([[1, 10]], 3, 7), [[3, 7]]);
  assert.deepEqual(gapIntervals([[1, 3], [6, 8]], 1, 10), [[3, 6], [8, 10]]);
  assert.equal(coveredLength([[0, 5], [5, 10]]), 10);
});

test('v1 与 v2 遥测归一化为同一内部形态，旧编码不被丢弃', () => {
  const v1 = normalizeTelemetry({ wire: 'v1', line: 'west', period: [10, 20], tick: 1 });
  const v2 = normalizeTelemetry({ wire: 'v2', route: 'west', range: { from: 10, to: 20 }, tick: 1 });
  assert.equal(v1.line, 'west');
  assert.deepEqual(v1.period, [10, 20]);
  assert.deepEqual(v2.period, [10, 20]);
  assert.equal(v2.wire, 'v2');
  assert.throws(() => normalizeTelemetry({ wire: 'v3' }), /线路编码/);
  const encoded = encodeTelemetry({ wire: 'v1', line: 'east', period: [1, 2] });
  assert.equal(encoded.wire, 'v1');
  assert.deepEqual(normalizeTelemetry(encoded).period, [1, 2]);
});

test('摘要稳定且对字节变化敏感', () => {
  assert.equal(sha256HexOfText('合成固件块 r41/p0\n'), '0cad9dbbb09bc605be99b3c1fe2664287289e8926422fba236475a2ae0c764be');
  assert.notEqual(sha256HexOfText('x'), sha256HexOfText('y'));
});

export function makeTempState() {
  const dir = mkdtempSync(join(tmpdir(), 'ota-test-'));
  return {
    dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
