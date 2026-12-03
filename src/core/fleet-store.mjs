import { Journal } from './journal.mjs';
import { stableId } from '../lib/util.mjs';

export const AttemptStatus = Object.freeze({
  QUEUED: 'queued',
  DOWNLOADING: 'downloading',
  DOWNLOADED: 'downloaded',
  INSTALLED: 'installed',
  PENDING_CONFIRM: 'pending-confirm',
  CONFIRMED: 'confirmed',
  ROLLED_BACK: 'rolled-back',
  BRICKED: 'bricked',
  SUPERSEDED: 'superseded',
  FAILED: 'failed',
});

// 一次升级在“下载成功”之后还可能走到的未完成状态。
export const UNCONFIRMED_STATUSES = new Set([
  AttemptStatus.DOWNLOADED,
  AttemptStatus.INSTALLED,
  AttemptStatus.PENDING_CONFIRM,
]);

export function initialFleetState() {
  return {
    initialized: false,
    profiles: null,
    devices: {},
    cohorts: {},
    recovery: { queue: [], garage: [] },
    substitutes: [],
  };
}

function ensureDevice(state, vehicleId) {
  const device = state.devices[vehicleId];
  if (!device) {
    throw new Error(`设备 ${vehicleId} 不在台账中`);
  }
  return device;
}

function findAttempt(device, attemptId) {
  const attempt = device.attempts[attemptId];
  if (!attempt) {
    throw new Error(`设备 ${device.vehicleId} 没有尝试 ${attemptId}`);
  }
  return attempt;
}

// 事件归约器：纯函数式折叠，重启回放得到的状态与实时执行一致。
export function fleetReducer(event, state) {
  const { type, payload } = event;
  switch (type) {
    case 'scenario-initialized': {
      state.initialized = true;
      state.profiles = payload.profiles;
      for (const [vehicleId, device] of Object.entries(payload.devices)) {
        state.devices[vehicleId] = device;
      }
      return state;
    }
    case 'cohort-created': {
      state.cohorts[payload.cohortId] = {
        cohortId: payload.cohortId,
        packageId: payload.packageId,
        window: payload.window,
        trafficBudgetBytes: payload.trafficBudgetBytes,
        vehicles: payload.vehicles,
        status: 'open',
        createdAt: event.atMs,
        attempts: payload.attemptIds,
        attemptIds: payload.attemptIds,
        partsTotal: payload.partsTotal,
      };
      for (const vehicleId of payload.vehicles) {
        const device = ensureDevice(state, vehicleId);
        const attemptId = payload.attemptIds[vehicleId];
        device.attempts[attemptId] = {
          attemptId,
          cohortId: payload.cohortId,
          packageId: payload.packageId,
          status: AttemptStatus.QUEUED,
          partsTotal: payload.partsTotal[vehicleId],
          partsHeld: [],
          bytesHeld: 0,
          slot: null,
          installedAt: null,
          confirmedAt: null,
          selfCheck: null,
          bootId: null,
          resultUnknown: false,
        };
        device.pendingCohort = payload.cohortId;
      }
      return state;
    }
    case 'download-accepted': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      attempt.status = AttemptStatus.DOWNLOADING;
      return state;
    }
    case 'part-received': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      if (!attempt.partsHeld.includes(payload.partId)) {
        attempt.partsHeld.push(payload.partId);
        attempt.bytesHeld += payload.bytes;
      }
      attempt.status = AttemptStatus.DOWNLOADING;
      return state;
    }
    case 'download-completed': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      attempt.partsHeld = [...new Set([...attempt.partsHeld, ...payload.parts])].sort();
      attempt.status = AttemptStatus.DOWNLOADED;
      return state;
    }
    case 'download-interrupted': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      attempt.status = AttemptStatus.DOWNLOADING;
      attempt.lastInterruption = { atMs: event.atMs, afterPart: payload.afterPart };
      return state;
    }
    case 'install-result-unknown': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      attempt.resultUnknown = true;
      return state;
    }
    case 'slot-written': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      attempt.slot = payload.slot;
      attempt.installedAt = event.atMs;
      attempt.status = AttemptStatus.INSTALLED;
      attempt.resultUnknown = false;
      device.slots[payload.slot] = {
        packageId: attempt.packageId,
        state: 'candidate',
        writtenAt: event.atMs,
        attemptId: payload.attemptId,
      };
      return state;
    }
    case 'trial-booted': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      const slot = device.slots[payload.slot];
      if (slot) {
        slot.state = 'trial';
      }
      attempt.status = AttemptStatus.PENDING_CONFIRM;
      attempt.selfCheck = payload.selfCheck;
      attempt.bootId = payload.bootId;
      device.lastTrial = { atMs: event.atMs, attemptId: payload.attemptId, slot: payload.slot, selfCheck: payload.selfCheck };
      return state;
    }
    case 'self-check-reported': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      attempt.selfCheck = payload.selfCheck;
      if (device.lastTrial?.attemptId === payload.attemptId) {
        device.lastTrial.selfCheck = payload.selfCheck;
      }
      return state;
    }
    case 'boot-confirmed': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      attempt.status = AttemptStatus.CONFIRMED;
      attempt.confirmedAt = event.atMs;
      attempt.selfCheck = 'pass';
      device.activeSlot = payload.slot;
      device.activeVersion = attempt.packageId;
      device.bootId = payload.bootId;
      for (const [slotId, slot] of Object.entries(device.slots)) {
        slot.state = slotId === payload.slot ? 'active' : 'stale';
      }
      device.bricked = false;
      device.pendingCohort = null;
      const cohort = state.cohorts[attempt.cohortId];
      if (cohort) {
        cohort.status = cohort.status === 'open' ? 'in-progress' : cohort.status;
      }
      return state;
    }
    case 'auto-reverted': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      attempt.status = AttemptStatus.ROLLED_BACK;
      attempt.selfCheck = payload.selfCheck;
      if (device.slots[payload.slot]) {
        device.slots[payload.slot].state = 'reverted';
      }
      device.activeSlot = payload.activeSlot;
      device.activeVersion = payload.activeVersion;
      device.bootId = payload.bootId;
      device.pendingCohort = null;
      state.recovery.queue.push({
        vehicleId: device.vehicleId,
        attemptId: attempt.attemptId,
        mode: 'local',
        reason: payload.reason,
        atMs: event.atMs,
        resolved: true,
      });
      return state;
    }
    case 'device-bricked': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      attempt.status = AttemptStatus.BRICKED;
      attempt.selfCheck = payload.selfCheck;
      device.bricked = true;
      device.activeVersion = null;
      device.activeSlot = null;
      device.bootId = null;
      device.pendingCohort = null;
      state.recovery.queue.push({
        vehicleId: device.vehicleId,
        attemptId: attempt.attemptId,
        mode: 'garage',
        reason: payload.reason,
        atMs: event.atMs,
        resolved: false,
      });
      return state;
    }
    case 'garage-scheduled': {
      state.recovery.garage.push({
        vehicleId: payload.vehicleId,
        slot: payload.slot,
        attemptId: payload.attemptId,
        packageId: payload.packageId,
        scheduledAt: event.atMs,
        status: 'scheduled',
      });
      const queued = state.recovery.queue.find(item => item.vehicleId === payload.vehicleId && item.mode === 'garage' && !item.resolved);
      if (queued) {
        queued.garageSlot = payload.slot;
      }
      return state;
    }
    case 'garage-recovered': {
      const device = ensureDevice(state, payload.vehicleId);
      device.bricked = false;
      device.activeVersion = payload.packageId;
      device.activeSlot = 'A';
      device.bootId = payload.bootId;
      device.slots = {
        A: { packageId: payload.packageId, state: 'active', writtenAt: event.atMs, attemptId: payload.attemptId },
      };
      for (const attempt of Object.values(device.attempts)) {
        if (attempt.status === AttemptStatus.BRICKED) {
          attempt.status = AttemptStatus.FAILED;
        }
      }
      const queued = state.recovery.queue.find(item => item.vehicleId === device.vehicleId && item.mode === 'garage');
      if (queued) {
        queued.resolved = true;
        queued.resolvedAtMs = event.atMs;
      }
      const schedule = state.recovery.garage.find(item => item.vehicleId === device.vehicleId && item.status === 'scheduled');
      if (schedule) {
        schedule.status = 'recovered';
      }
      return state;
    }
    case 'device-rebooted': {
      const device = ensureDevice(state, payload.vehicleId);
      device.lastReboot = { atMs: event.atMs, reason: payload.reason };
      return state;
    }
    case 'attempt-superseded': {
      const device = ensureDevice(state, payload.vehicleId);
      const attempt = findAttempt(device, payload.attemptId);
      if (attempt.status === AttemptStatus.QUEUED || attempt.status === AttemptStatus.DOWNLOADING) {
        attempt.status = AttemptStatus.SUPERSEDED;
      }
      return state;
    }
    case 'substitute-assigned': {
      state.substitutes.push({
        vehicleId: payload.vehicleId,
        line: payload.line,
        shiftId: payload.shiftId,
        atMs: event.atMs,
        releasedAt: null,
      });
      const device = ensureDevice(state, payload.vehicleId);
      device.assignedLine = payload.line;
      return state;
    }
    case 'substitute-released': {
      const assignment = state.substitutes.find(item => item.vehicleId === payload.vehicleId && item.releasedAt === null);
      if (assignment) {
        assignment.releasedAt = event.atMs;
      }
      const device = ensureDevice(state, payload.vehicleId);
      device.assignedLine = null;
      return state;
    }
    default:
      return state;
  }
}

// 设备台账读写门面：命令方法负责校验、幂等与追加事件。
export class FleetStore {
  constructor(stateDir) {
    this.journal = new Journal(stateDir);
    this.state = this.journal.fold(initialFleetState(), fleetReducer);
  }

  persist() {
    this.journal.snapshot(this.state);
  }

  get profiles() {
    if (!this.state.initialized) {
      throw new Error('场景尚未初始化：先运行 init');
    }
    return this.state.profiles;
  }

  listVehicles() {
    return Object.keys(this.state.devices).sort();
  }

  getDevice(vehicleId) {
    return ensureDevice(this.state, vehicleId);
  }

  findAttempt(vehicleId, attemptId) {
    return findAttempt(this.state, vehicleId);
  }

  #append(type, payload, commandId, atMs) {
    const event = this.journal.append(type, payload, { commandId, atMs });
    fleetReducer(event, this.state);
    this.persist();
    return event;
  }

  // 同一命令重放：返回既有事件，标记 deduped。
  #dedupe(commandId) {
    const existing = this.journal.dedupe(commandId);
    return existing ? { deduped: true, event: existing } : { deduped: false, event: null };
  }

  init(profiles, atMs, options = {}) {
    const commandId = options.commandId ?? 'cmd-init';
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return { ...hit, result: null };
    }
    if (this.state.initialized) {
      throw new Error('场景已经初始化，如需重建请使用新的状态目录或 reset');
    }
    const devices = {};
    for (const [vehicleId, spec] of Object.entries(profiles.vehicles)) {
      const board = profiles.boards[spec.board];
      const baseline = profiles.baselines[spec.board];
      devices[vehicleId] = {
        vehicleId,
        line: spec.line,
        board: spec.board,
        slotsTotal: board.slots,
        revertMode: board.revert,
        bootVersion: board.boot,
        activeVersion: baseline,
        activeSlot: 'A',
        bootId: `boot-${vehicleId}-0`,
        bricked: false,
        pendingCohort: null,
        assignedLine: null,
        slots: {
          A: { packageId: baseline, state: 'active', writtenAt: atMs, attemptId: null },
        },
        attempts: {},
      };
    }
    const event = this.#append('scenario-initialized', { profiles, devices }, commandId, atMs);
    return { deduped: false, event, result: Object.keys(devices) };
  }

  createCohort({ packageId, vehicles, window, trafficBudgetBytes }, atMs, options = {}) {
    const commandId = options.commandId
      ?? stableId('cmd-cohort', [packageId, vehicles.slice().sort().join(','), window.join('-')]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return { deduped: true, event: hit.event, result: this.state.cohorts[hit.event.payload.cohortId] };
    }
    const spec = this.profiles.packages[packageId];
    if (!spec) {
      throw new Error(`台账没有升级包 ${packageId}`);
    }
    const cohortId = options.cohortId ?? stableId('cohort', [packageId, vehicles.slice().sort().join(','), window.join('-')]);
    if (this.state.cohorts[cohortId]) {
      throw new Error(`批次 ${cohortId} 已存在`);
    }
    const attemptIds = {};
    const partsTotal = {};
    for (const vehicleId of vehicles) {
      const device = ensureDevice(this.state, vehicleId);
      if (!spec.boards.includes(device.board)) {
        throw new Error(`车辆 ${vehicleId} 板型 ${device.board} 不允许包 ${packageId}`);
      }
      if (device.bricked) {
        throw new Error(`车辆 ${vehicleId} 已砖化，须先恢复`);
      }
      if (device.pendingCohort) {
        throw new Error(`车辆 ${vehicleId} 已有进行中的批次 ${device.pendingCohort}`);
      }
      if (device.activeVersion === packageId) {
        throw new Error(`车辆 ${vehicleId} 已运行 ${packageId}，重复安装被拒绝`);
      }
      attemptIds[vehicleId] = stableId('att', [cohortId, vehicleId]);
      partsTotal[vehicleId] = spec.parts.length;
    }
    const event = this.#append('cohort-created', {
      cohortId,
      packageId,
      window,
      trafficBudgetBytes,
      vehicles,
      attemptIds,
      partsTotal,
    }, commandId, atMs);
    return { deduped: false, event, result: this.state.cohorts[cohortId] };
  }

  recordPart(vehicleId, attemptId, partId, bytes, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-part', [attemptId, partId]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const device = ensureDevice(this.state, vehicleId);
    const attempt = findAttempt(device, attemptId);
    if (attempt.status === AttemptStatus.CONFIRMED || attempt.status === AttemptStatus.SUPERSEDED) {
      return { deduped: false, event: null, skipped: true, reason: `尝试已是 ${attempt.status}` };
    }
    if (attempt.status === AttemptStatus.QUEUED) {
      this.#append('download-accepted', { vehicleId, attemptId }, `${commandId}-accept`, atMs);
    }
    const event = this.#append('part-received', { vehicleId, attemptId, partId, bytes }, commandId, atMs);
    return { deduped: false, event };
  }

  completeDownload(vehicleId, attemptId, parts, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-dl', [attemptId]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const device = ensureDevice(this.state, vehicleId);
    const attempt = findAttempt(device, attemptId);
    const event = this.#append('download-completed', { vehicleId, attemptId, parts }, commandId, atMs);
    return { deduped: false, event };
  }

  interruptDownload(vehicleId, attemptId, afterPart, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-dlint', [attemptId, afterPart ?? 'none', String(atMs)]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const event = this.#append('download-interrupted', { vehicleId, attemptId, afterPart }, commandId, atMs);
    return { deduped: false, event };
  }

  markInstallUnknown(vehicleId, attemptId, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-unk', [attemptId, String(atMs)]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const event = this.#append('install-result-unknown', { vehicleId, attemptId }, commandId, atMs);
    return { deduped: false, event };
  }

  writeSlot(vehicleId, attemptId, slot, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-write', [attemptId, slot]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const device = ensureDevice(this.state, vehicleId);
    const attempt = findAttempt(device, attemptId);
    const event = this.#append('slot-written', { vehicleId, attemptId, slot }, commandId, atMs);
    return { deduped: false, event };
  }

  trialBoot(vehicleId, attemptId, slot, selfCheck, bootId, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-trial', [attemptId, bootId]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const event = this.#append('trial-booted', {
      vehicleId, attemptId, slot, selfCheck, bootId,
    }, commandId, atMs);
    return { deduped: false, event };
  }

  // 自检独立回报：与试启动分离，重复 trial 被幂等挡住时仍可更新真实自检结果。
  reportSelfCheck(vehicleId, attemptId, selfCheck, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-selfcheck', [attemptId, selfCheck, String(atMs)]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    if (!['pending', 'pass', 'fail'].includes(selfCheck)) {
      throw new Error(`自检状态只能是 pending/pass/fail，收到 ${selfCheck}`);
    }
    const event = this.#append('self-check-reported', { vehicleId, attemptId, selfCheck }, commandId, atMs);
    return { deduped: false, event };
  }

  confirmBoot(vehicleId, attemptId, slot, bootId, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-confirm', [attemptId, bootId]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const event = this.#append('boot-confirmed', { vehicleId, attemptId, slot, bootId }, commandId, atMs);
    return { deduped: false, event };
  }

  autoRevert(vehicleId, attemptId, slot, selfCheck, reason, atMs, options = {}) {
    const device = ensureDevice(this.state, vehicleId);
    const commandId = options.commandId ?? stableId('cmd-revert', [attemptId, device.bootId]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const priorSlot = device.slots.A;
    const event = this.#append('auto-reverted', {
      vehicleId,
      attemptId,
      slot,
      selfCheck,
      reason,
      activeSlot: 'A',
      activeVersion: priorSlot?.packageId ?? null,
      bootId: `${device.bootId}-r`,
    }, commandId, atMs);
    return { deduped: false, event };
  }

  brick(vehicleId, attemptId, slot, selfCheck, reason, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-brick', [attemptId, String(atMs)]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const event = this.#append('device-bricked', {
      vehicleId, attemptId, slot, selfCheck, reason,
    }, commandId, atMs);
    return { deduped: false, event };
  }

  scheduleGarage(vehicleId, slot, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-garage', [vehicleId, slot.join('-')]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const known = this.profiles.service.garageSlots
      .some(([start, end]) => start === slot[0] && end === slot[1]);
    if (!known) {
      throw new Error(`维修窗口 ${slot.join('-')} 不在台账预留窗口内`);
    }
    const device = ensureDevice(this.state, vehicleId);
    const openItem = this.state.recovery.queue
      .find(item => item.vehicleId === vehicleId && item.mode === 'garage' && !item.resolved);
    if (!openItem) {
      throw new Error(`车辆 ${vehicleId} 没有待现场恢复的队列项`);
    }
    const event = this.#append('garage-scheduled', {
      vehicleId,
      slot,
      attemptId: openItem.attemptId,
      packageId: options.packageId ?? device.slots.A?.packageId ?? this.profiles.baselines[device.board],
    }, commandId, atMs);
    return { deduped: false, event };
  }

  garageRecover(vehicleId, packageId, bootId, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-grec', [vehicleId, bootId]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const device = ensureDevice(this.state, vehicleId);
    const openItem = this.state.recovery.queue
      .find(item => item.vehicleId === vehicleId && item.mode === 'garage');
    const event = this.#append('garage-recovered', {
      vehicleId,
      attemptId: openItem?.attemptId ?? null,
      packageId,
      bootId,
    }, commandId, atMs);
    return { deduped: false, event };
  }

  reboot(vehicleId, reason, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-reboot', [vehicleId, reason, String(atMs)]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const event = this.#append('device-rebooted', { vehicleId, reason }, commandId, atMs);
    return { deduped: false, event };
  }

  assignSubstitute(vehicleId, line, shiftId, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-sub', [vehicleId, line, shiftId]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const event = this.#append('substitute-assigned', { vehicleId, line, shiftId }, commandId, atMs);
    return { deduped: false, event };
  }

  releaseSubstitute(vehicleId, atMs, options = {}) {
    const commandId = options.commandId ?? stableId('cmd-subrel', [vehicleId, String(atMs)]);
    const hit = this.#dedupe(commandId);
    if (hit.deduped) {
      return hit;
    }
    const event = this.#append('substitute-released', { vehicleId }, commandId, atMs);
    return { deduped: false, event };
  }

  // ---- 查询侧 ----
  cohorts() {
    return Object.values(this.state.cohorts);
  }

  cohort(cohortId) {
    const cohort = this.state.cohorts[cohortId];
    if (!cohortId || !cohort) {
      throw new Error(`没有批次 ${cohortId}`);
    }
    return cohort;
  }

  pendingConfirmVehicles() {
    const result = [];
    for (const device of Object.values(this.state.devices)) {
      for (const attempt of Object.values(device.attempts)) {
        if (UNCONFIRMED_STATUSES.has(attempt.status)) {
          result.push({ vehicleId: device.vehicleId, attemptId: attempt.attemptId, status: attempt.status, packageId: attempt.packageId });
        }
      }
    }
    return result;
  }

  recoveryQueue() {
    return this.state.recovery.queue;
  }

  garageSchedule() {
    return this.state.recovery.garage;
  }

  // 重启后核对设备真实持有的片段与活动版本：直接从归约状态读取。
  reconcileReport() {
    return Object.values(this.state.devices).map(device => {
      const latestAttempt = Object.values(device.attempts).sort((a, b) => b.attemptId.localeCompare(a.attemptId))[0] ?? null;
      return {
        vehicleId: device.vehicleId,
        board: device.board,
        bricked: device.bricked,
        activeVersion: device.activeVersion,
        activeSlot: device.activeSlot,
        bootId: device.bootId,
        slots: Object.entries(device.slots).map(([slotId, slot]) => ({ slot: slotId, ...slot })),
        latestAttempt: latestAttempt && {
          attemptId: latestAttempt.attemptId,
          packageId: latestAttempt.packageId,
          status: latestAttempt.status,
          partsHeld: latestAttempt.partsHeld,
          bytesHeld: latestAttempt.bytesHeld,
          resultUnknown: latestAttempt.resultUnknown,
        },
      };
    });
  }
}
