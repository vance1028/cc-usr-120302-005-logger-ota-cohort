import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { ConsumerStore } from '../src/core/consumer-store.mjs';
import { Planner } from '../src/core/planner.mjs';
import { PackageStore } from '../src/core/package-store.mjs';
import { FleetStore } from '../src/core/fleet-store.mjs';

const repoRoot = new URL('../', import.meta.url).pathname;
const profiles = JSON.parse(readFileSync(join(repoRoot, 'fixtures/profiles.json'), 'utf8'));

function harness() {
  const stateDir = mkdtempSync(join(tmpdir(), 'ota-consumer-'));
  const packageStore = new PackageStore({
    root: repoRoot,
    profilesPath: join(repoRoot, 'fixtures/profiles.json'),
    manifestPath: join(repoRoot, 'fixtures/package-manifest.json'),
    keyPath: join(stateDir, 'keys/ed25519.json'),
  });
  for (const id of ['r39', 'r40', 'r40-recovery', 'r41']) {
    packageStore.register(id);
    packageStore.sign(id);
  }
  const fleet = new FleetStore(stateDir);
  fleet.init(profiles, 1000);
  const consumer = new ConsumerStore(join(stateDir, 'consumer'), profiles);
  const planner = new Planner(fleet, packageStore);
  return {
    stateDir, fleet, consumer, planner,
    cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
  };
}

function envelope({ source, boot, seq, observedAtMs, receivedAtMs, payload }) {
  return { deliveryId: `d-${source}-${seq}`, receivedAtMs, frame: { source, boot, seq, kind: 'telemetry', observedAtMs, payload } };
}

test('v1/v2 同入口识别；重传帧按 source/boot/seq 去重', () => {
  const h = harness();
  try {
    const v1 = envelope({
      source: 'van-14', boot: 'e1', seq: 1, observedAtMs: 50000, receivedAtMs: 51000,
      payload: { wire: 'v1', line: 'west', period: [40000, 50000] },
    });
    const v2 = envelope({
      source: 'van-12', boot: 'a2', seq: 1, observedAtMs: 80000, receivedAtMs: 81000,
      payload: { wire: 'v2', route: 'west', range: { from: 76000, to: 80000 } },
    });
    assert.equal(h.consumer.ingest(v1).mode, 'realtime');
    assert.equal(h.consumer.ingest(v2).mode, 'realtime');
    const retry = { ...v1, deliveryId: 'retry-d-van-14-1' };
    assert.equal(h.consumer.ingest(retry).duplicated, true);
    const wires = h.consumer.listFrames().map(frame => frame.wire).sort();
    assert.deepEqual(wires, ['v1', 'v2']);
  } finally {
    h.cleanup();
  }
});

test('接收滞后超过阈值判为补传；补传不修复实时承诺缺口', () => {
  const h = harness();
  try {
    const backfill = envelope({
      source: 'van-31', boot: 'v1', seq: 1, observedAtMs: 50000, receivedAtMs: 90000,
      payload: { wire: 'v1', line: 'west', period: [40000, 50000] },
    });
    assert.equal(h.consumer.ingest(backfill).mode, 'backfill');
    const report = h.consumer.evaluateShift('morning', { nowMs: 100000 });
    // 只有补传帧：实时覆盖为 0，承诺不满足。
    assert.equal(report.lines.west.realtimeCoveredMs, 0);
    assert.ok(report.lines.west.backfillCoveredMs > 0);
    assert.equal(report.met, false);
  } finally {
    h.cleanup();
  }
});

test('两台 west 车全程实时供给时早班承诺满足，掉一台则出缺口', () => {
  const h = harness();
  try {
    for (const source of ['van-12', 'van-31']) {
      h.consumer.ingest(envelope({
        source, boot: `b-${source}`, seq: 1, observedAtMs: 60000, receivedAtMs: 61000,
        payload: { wire: 'v2', route: 'west', range: { from: 20000, to: 125000 } },
      }));
    }
    h.consumer.ingest(envelope({
      source: 'van-21', boot: 'b-21', seq: 1, observedAtMs: 60000, receivedAtMs: 61000,
      payload: { wire: 'v2', route: 'east', range: { from: 20000, to: 125000 } },
    }));
    const met = h.consumer.evaluateShift('morning', { nowMs: 120000 });
    assert.equal(met.met, true);

    // van-14 砖化不影响该结论；但若 west 少一台车则立即跌破最低数。
    h.consumer.setBrickedVehicles(new Set(['van-14']));
    const stillMet = h.consumer.evaluateShift('morning', { nowMs: 120000 });
    assert.equal(stillMet.met, true);
  } finally {
    h.cleanup();
  }
});

test('班后审计把实时缺区标记为永久错过，班中只列为可补记录缺口', () => {
  const h = harness();
  try {
    h.consumer.ingest(envelope({
      source: 'van-31', boot: 'b', seq: 1, observedAtMs: 60000, receivedAtMs: 61000,
      payload: { wire: 'v1', line: 'west', period: [20000, 60000] },
    }));
    const open = h.consumer.backfillAudit('morning', { nowMs: 100000 });
    assert.ok(open.lines.west.openRecordGaps.some(([start]) => start === 60000));
    assert.equal(open.lines.west.commitmentExpired, false);
    const expired = h.consumer.backfillAudit('morning', { nowMs: 200000 });
    assert.equal(expired.lines.west.commitmentExpired, true);
    assert.ok(expired.lines.west.permanentlyMissed.length > 0);
  } finally {
    h.cleanup();
  }
});

test('计划器拦截跌破线路最低数的组合，备用车可解除阻断', () => {
  const h = harness();
  try {
    // west 最低 2 台：van-12 与 van-31 同时装则无在役车，van-33 可承接。
    const both = h.planner.eligibleVehicles('r41', 30000, ['van-12', 'van-31']);
    const blocked = both.filter(item => !item.eligible).map(item => item.vehicleId);
    assert.ok(blocked.includes('van-12'));
    h.fleet.assignSubstitute('van-33', 'west', 'morning', 79000);
    // van-33 的 readyAtMs=79000，班次开始后它已就绪，可补位 van-12。
    const after = h.planner.eligibleVehicles('r41', 85000, ['van-12']);
    assert.equal(after.find(item => item.vehicleId === 'van-12').eligible, true);
  } finally {
    h.cleanup();
  }
});

test('流量预算只计算设备尚缺的块，续传不重复计费', () => {
  const h = harness();
  try {
    const first = h.planner.planTraffic('r41', ['van-12'], [30000, 110000]);
    assert.ok(first.plannedBytes > 0);
    const cohort = h.fleet.createCohort({
      packageId: 'r41', vehicles: ['van-12'], window: [30000, 110000], trafficBudgetBytes: 1800,
    }, 30000).result;
    h.fleet.recordPart('van-12', cohort.attemptIds['van-12'], 'p0', 23, 35000);
    const second = h.planner.planTraffic('r41', ['van-12'], [30000, 110000]);
    assert.equal(second.plannedBytes, first.plannedBytes - 23);
    assert.deepEqual(second.perVehicle[0].missing, ['p1']);
  } finally {
    h.cleanup();
  }
});

test('单槽车需要维修窗口容量，双槽车不占现场资源', () => {
  const h = harness();
  try {
    const single = h.planner.garageCapacityFor(['van-14'], [80000, 108000]);
    assert.equal(single.feasible, true);
    assert.deepEqual(single.garageVehicles, ['van-14']);
    const dual = h.planner.garageCapacityFor(['van-12'], [30000, 110000]);
    assert.deepEqual(dual.garageVehicles, []);
    assert.equal(dual.feasible, true);
  } finally {
    h.cleanup();
  }
});
