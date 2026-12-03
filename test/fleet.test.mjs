import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { PackageStore } from '../src/core/package-store.mjs';
import { FleetStore, AttemptStatus } from '../src/core/fleet-store.mjs';
import { DeviceAgent } from '../src/core/device-agent.mjs';
import { Clock } from '../src/lib/clock.mjs';

const repoRoot = new URL('../', import.meta.url).pathname;
const profiles = JSON.parse(readFileSync(join(repoRoot, 'fixtures/profiles.json'), 'utf8'));

function harness() {
  const stateDir = mkdtempSync(join(tmpdir(), 'ota-fleet-'));
  const clock = new Clock(1000);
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
  const agent = new DeviceAgent({ fleet, packageStore, clock });
  return {
    stateDir, clock, packageStore, fleet, agent,
    cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
  };
}

test('双槽设备：下载中断后续传，首启确认后活动版本切换', () => {
  const h = harness();
  try {
    const { fleet, agent, clock } = h;
    const cohort = fleet.createCohort({
      packageId: 'r41', vehicles: ['van-12'], window: [30000, 110000], trafficBudgetBytes: 1800,
    }, 30000).result;
    const attemptId = cohort.attemptIds['van-12'];

    agent.pushPart('van-12', attemptId, 'p0', { atMs: 40000 });
    const again = agent.pushPart('van-12', attemptId, 'p0', { atMs: 40001 });
    assert.equal(again.skipped, true); // 已持块不重复下载
    agent.interrupt('van-12', attemptId, 'p0', { atMs: 45000 });
    const resumed = agent.resumeDownload('van-12', attemptId, { atMs: 50000 });
    assert.equal(resumed.complete, true);

    agent.install('van-12', attemptId, { atMs: 60000 });
    const trial = agent.trialBoot('van-12', attemptId, {}, { atMs: 65000 });
    assert.equal(trial.slot, 'B');
    assert.throws(() => agent.confirm('van-12', attemptId, { atMs: 66000 }), /自检/);
    agent.reportSelfCheck('van-12', attemptId, 'pass', 70000);
    agent.confirm('van-12', attemptId, { atMs: 75000 });

    const device = fleet.getDevice('van-12');
    assert.equal(device.activeVersion, 'r41');
    assert.equal(device.activeSlot, 'B');
    assert.equal(device.attempts[attemptId].status, AttemptStatus.CONFIRMED);
    assert.equal(fleet.pendingConfirmVehicles().length, 0);
  } finally {
    h.cleanup();
  }
});

test('双槽首启失败自动回退到 A，活动版本恢复且不砖化', () => {
  const h = harness();
  try {
    const { fleet, agent } = h;
    const cohort = fleet.createCohort({
      packageId: 'r41', vehicles: ['van-31'], window: [30000, 110000], trafficBudgetBytes: 1800,
    }, 30000).result;
    const attemptId = cohort.attemptIds['van-31'];
    agent.resumeDownload('van-31', attemptId, { atMs: 40000 });
    agent.install('van-31', attemptId, { atMs: 50000 });
    agent.failFirstBoot('van-31', attemptId, {}, { atMs: 60000 });

    const device = fleet.getDevice('van-31');
    assert.equal(device.bricked, false);
    assert.equal(device.activeVersion, 'r40');
    assert.equal(device.activeSlot, 'A');
    assert.equal(device.attempts[attemptId].status, AttemptStatus.ROLLED_BACK);
    const localItem = fleet.recoveryQueue().find(item => item.vehicleId === 'van-31');
    assert.equal(localItem.mode, 'local');
    assert.equal(localItem.resolved, true);
  } finally {
    h.cleanup();
  }
});

test('单槽首启失败砖化并进入现场恢复，维修窗口恢复后重新上线', () => {
  const h = harness();
  try {
    const { fleet, agent } = h;
    const cohort = fleet.createCohort({
      packageId: 'r40-recovery', vehicles: ['van-14'], window: [80000, 108000], trafficBudgetBytes: 1800,
    }, 80000).result;
    const attemptId = cohort.attemptIds['van-14'];
    agent.resumeDownload('van-14', attemptId, { atMs: 85000 });
    agent.install('van-14', attemptId, { atMs: 90000 });
    agent.failFirstBoot('van-14', attemptId, {}, { atMs: 95000 });

    const device = fleet.getDevice('van-14');
    assert.equal(device.bricked, true);
    assert.equal(device.attempts[attemptId].status, AttemptStatus.BRICKED);
    const queued = fleet.recoveryQueue().find(item => item.vehicleId === 'van-14' && item.mode === 'garage');
    assert.equal(queued.resolved, false);

    assert.throws(() => fleet.scheduleGarage('van-14', [130000, 140000], 105000), /预留窗口/);
    fleet.scheduleGarage('van-14', [110000, 130000], 105000);
    fleet.garageRecover('van-14', 'r40-recovery', 'boot-van-14-rec', 115000);
    assert.equal(fleet.getDevice('van-14').bricked, false);
    assert.equal(fleet.getDevice('van-14').activeVersion, 'r40-recovery');
  } finally {
    h.cleanup();
  }
});

test('同一批次重复发起幂等，已运行版本的车不会被重复安装', () => {
  const h = harness();
  try {
    const { fleet } = h;
    const first = fleet.createCohort({
      packageId: 'r41', vehicles: ['van-12'], window: [30000, 110000], trafficBudgetBytes: 1800,
    }, 30000);
    const second = fleet.createCohort({
      packageId: 'r41', vehicles: ['van-12'], window: [30000, 110000], trafficBudgetBytes: 1800,
    }, 40000);
    assert.equal(second.deduped, true);
    assert.equal(second.event.eventId, first.event.eventId);

    const device = fleet.getDevice('van-12');
    device.activeVersion = 'r41';
    device.pendingCohort = null;
    // 已运行目标版本：任何新批次都构成重复安装，必须拒绝。
    assert.throws(() => fleet.createCohort({
      packageId: 'r41', vehicles: ['van-12'], window: [50000, 90000], trafficBudgetBytes: 1800,
    }, 50000), /已运行/);
  } finally {
    h.cleanup();
  }
});

test('控制端重启后回放 journal，片段持有与活动版本与中断时一致', () => {
  const h = harness();
  try {
    const { stateDir, fleet, agent } = h;
    const cohort = fleet.createCohort({
      packageId: 'r41', vehicles: ['van-12'], window: [30000, 110000], trafficBudgetBytes: 1800,
    }, 30000).result;
    const attemptId = cohort.attemptIds['van-12'];
    agent.pushPart('van-12', attemptId, 'p0', { atMs: 40000 });
    agent.interrupt('van-12', attemptId, 'p0', { atMs: 45000 });
    agent.reportInstallUnknown('van-12', attemptId, { atMs: 46000 });

    // 重新打开台账：全部状态由 journal 重建。
    const rebuilt = new FleetStore(stateDir);
    const report = rebuilt.reconcileReport().find(item => item.vehicleId === 'van-12');
    assert.deepEqual(report.latestAttempt.partsHeld, ['p0']);
    assert.equal(report.latestAttempt.resultUnknown, true);
    assert.equal(report.activeVersion, 'r40');
    assert.equal(report.activeSlot, 'A');
  } finally {
    h.cleanup();
  }
});

test('下载完成不等于升级完成：未确认尝试进入待确认清单', () => {
  const h = harness();
  try {
    const { fleet, agent } = h;
    const cohort = fleet.createCohort({
      packageId: 'r41', vehicles: ['van-21'], window: [30000, 110000], trafficBudgetBytes: 1800,
    }, 30000).result;
    const attemptId = cohort.attemptIds['van-21'];
    agent.resumeDownload('van-21', attemptId, { atMs: 40000 });
    const pending = fleet.pendingConfirmVehicles();
    assert.equal(pending.some(item => item.vehicleId === 'van-21'), true);
    assert.equal(pending[0].status, AttemptStatus.DOWNLOADED);
  } finally {
    h.cleanup();
  }
});
