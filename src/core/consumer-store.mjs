import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeTelemetry } from '../lib/wire-codec.mjs';
import { clipIntervals, coveredLength, gapIntervals, mergeIntervals } from '../lib/intervals.mjs';
import { newId } from '../lib/util.mjs';

// 采集消费者：同一入口接收 v1 与 v2 编码；按接收滞后区分实时供给与缓存补传。
// 实时入口决定班次承诺是否满足；补传只补齐记录，永远不能追溯修复已经错过的承诺。
export class ConsumerStore {
  constructor(stateDir, profiles, { backfillLagMs = 10000 } = {}) {
    this.stateDir = resolve(stateDir);
    mkdirSync(this.stateDir, { recursive: true });
    this.framesPath = resolve(this.stateDir, 'telemetry.ndjson');
    this.profiles = profiles;
    this.backfillLagMs = backfillLagMs;
    this.frames = [];
    this.dedupeKeys = new Set();
    this.#load();
  }

  #load() {
    if (!existsSync(this.framesPath)) {
      return;
    }
    for (const line of readFileSync(this.framesPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
      const record = JSON.parse(line);
      this.frames.push(record);
      this.dedupeKeys.add(record.dedupeKey);
    }
  }

  // 原始帧由 source/boot/seq 唯一标识，重传（换 deliveryId）只登记一次。
  ingest(envelope, { receivedAtMsOverride = null } = {}) {
    const { deliveryId, receivedAtMs, frame } = envelope;
    const dedupeKey = `${frame.source}|${frame.boot}|${frame.seq}`;
    const duplicated = this.dedupeKeys.has(dedupeKey);
    if (duplicated) {
      return { duplicated: true, dedupeKey, deliveryId };
    }
    if (frame.kind !== 'telemetry') {
      return { ignored: true, reason: `非遥测帧：${frame.kind}`, deliveryId };
    }
    const normalized = normalizeTelemetry(frame.payload);
    const received = receivedAtMsOverride ?? receivedAtMs;
    const lag = received - frame.observedAtMs;
    const mode = lag > this.backfillLagMs ? 'backfill' : 'realtime';
    const record = {
      ...normalized,
      deliveryId,
      dedupeKey,
      source: frame.source,
      bootId: frame.boot,
      seq: frame.seq,
      observedAtMs: frame.observedAtMs,
      receivedAtMs: received,
      lagMs: lag,
      mode,
    };    appendFileSync(this.framesPath, `${JSON.stringify(record)}\n`);
    this.frames.push(record);
    this.dedupeKeys.add(dedupeKey);
    return { duplicated: false, mode, record };
  }

  // 允许设备侧直接投递已归一化的帧（演练入口）。
  ingestDirect({ source, bootId, seq, observedAtMs, receivedAtMs, explicitMode = null, ...payload }) {
    const envelope = {
      deliveryId: newId('d'),
      receivedAtMs,
      frame: {
        source,
        boot: bootId,
        seq,
        kind: 'telemetry',
        observedAtMs,
        payload,
      },
    };
    const result = this.ingest(envelope);
    if (explicitMode && !result.duplicated && result.record) {
      result.record.mode = explicitMode;
      this.#rewrite();
    }
    return result;
  }

  #rewrite() {
    const text = this.frames.map(record => JSON.stringify(record)).join('\n');
    writeFileSync(this.framesPath, text ? `${text}\n` : '');
  }

  #framesFor(line, shiftId) {
    const shift = this.profiles.service.shifts.find(item => item.id === shiftId);
    const [from, to] = shift.interval;
    const inShift = this.frames.filter(record => record.line === line
      && record.period[0] < to && record.period[1] > from
      && !this.#brickedAt(record.source));
    return { shift, from, to, inShift };
  }

  #brickedAt(source) {
    // 砖化车辆的缓存帧仍可补记录，但在设备恢复前不供给实时承诺。
    return this.brickedVehicles?.has(source) ?? false;
  }

  setBrickedVehicles(vehicleIds) {
    this.brickedVehicles = new Set(vehicleIds);
  }

  // 班次承诺：每个时间点需要至少 minByLine[line] 台车通过实时入口供给。
  // 用区间并集计数：把所有实时帧区间切片，统计每片上的活跃车辆数。
  evaluateShift(shiftId, { nowMs = Number.MAX_SAFE_INTEGER } = {}) {
    const lines = Object.keys(this.profiles.service.shifts
      .find(item => item.id === shiftId).minByLine);
    const report = { shiftId, lines: {}, met: true };
    for (const line of lines) {
      const { shift, from, to, inShift } = this.#framesFor(line, shiftId);
      const required = shift.minByLine[line];
      const realtime = inShift.filter(record => record.mode === 'realtime' && record.receivedAtMs <= nowMs);
      const backfill = inShift.filter(record => record.mode === 'backfill');

      const realtimeIntervals = mergeIntervals(realtime.map(record => clipIntervals([record.period], from, to)).flat());
      const backfillIntervals = mergeIntervals(backfill.map(record => clipIntervals([record.period], from, to)).flat());
      const allIntervals = mergeIntervals([...realtimeIntervals, ...backfillIntervals]);

      // 多点覆盖：按车辆拆分实时区间，再在时间轴上计数。
      const perVehicle = new Map();
      for (const record of realtime) {
        const list = perVehicle.get(record.source) ?? [];
        list.push(...clipIntervals([record.period], from, to));
        perVehicle.set(record.source, list);
      }
      const coverage = countCoverage([...perVehicle.values()].map(list => mergeIntervals(list)), from, to, required);
      const metEverywhere = coverage.shortfalls.length === 0;
      if (!metEverywhere) {
        report.met = false;
      }
      report.lines[line] = {
        required,
        realtimeVehicles: [...perVehicle.keys()].sort(),
        realtimeCoveredMs: coveredLength(realtimeIntervals),
        backfillCoveredMs: coveredLength(backfillIntervals),
        recordedCoveredMs: coveredLength(allIntervals),
        shiftLengthMs: to - from,
        met: metEverywhere,
        shortfalls: coverage.shortfalls,
        backfillableGaps: gapIntervals(allIntervals, from, to),
      };
    }
    return report;
  }

  // 某车失去观测后，判断其他车是否能在线路与班次内承接最低数。
  // 入参为 FleetStore 门面（需要 getDevice 等方法）。
  takeoverOptions(shiftId, lostVehicleId, fleet) {
    const shift = this.profiles.service.shifts.find(item => item.id === shiftId);
    const fleetState = fleet.state;
    const options = [];
    for (const [line, required] of Object.entries(shift.minByLine)) {
      const activeVehicles = this.#activeVehiclesFor(line, shiftId, fleetState, fleet, lostVehicleId);
      if (activeVehicles.length >= required) {
        options.push({ line, feasible: true, remaining: activeVehicles, required });
        continue;
      }
      const substitutes = this.#candidateSubstitutes(line, shift, fleetState, fleet);
      options.push({
        line,
        feasible: activeVehicles.length + substitutes.length >= required,
        remaining: activeVehicles,
        substitutes,
        required,
      });
    }
    return options;
  }

  #activeVehiclesFor(line, shiftId, fleetState, fleet, exclude = null) {
    const [from, to] = this.profiles.service.shifts.find(item => item.id === shiftId).interval;
    const sources = new Set();
    for (const record of this.frames) {
      if (record.line === line && record.mode === 'realtime'
        && record.period[0] < to && record.period[1] > from) {
        sources.add(record.source);
      }
    }
    for (const device of Object.values(fleetState.devices)) {
      if (device.assignedLine === line && !device.bricked) {
        sources.add(device.vehicleId);
      }
    }
    return [...sources].filter(source => source !== exclude).filter(source => {
      const device = fleetState.devices[source] ?? fleet.getDevice?.(source);
      return device && !device.bricked;
    }).sort();
  }

  #candidateSubstitutes(line, shift, fleetState, fleet) {
    const [shiftStart] = shift.interval;
    const profiles = fleet.profiles;
    return Object.values(fleetState.devices)
      .filter(device => device.line === null && !device.bricked && !device.assignedLine)
      .filter(device => (profiles.vehicles[device.vehicleId].eligibleSubstitute ?? []).includes(line))
      .filter(device => (profiles.vehicles[device.vehicleId].readyAtMs ?? 0) <= shiftStart)
      .map(device => device.vehicleId)
      .sort();
  }

  // 晚归缓存：区分还能补齐的记录缺口与实时承诺已经永久错过的区间。
  // 实时缺区只看实时帧；记录缺区看实时帧+补传帧的并集。
  backfillAudit(shiftId, { nowMs = Number.MAX_SAFE_INTEGER } = {}) {
    const audit = { shiftId, nowMs, lines: {} };
    const shift = this.profiles.service.shifts.find(item => item.id === shiftId);
    const [from, to] = shift.interval;
    const expired = to <= nowMs;
    for (const [line, required] of Object.entries(shift.minByLine)) {
      const detail = this.evaluateShift(shiftId, { nowMs }).lines[line];
      // 记录层面：所有已到帧（实时+补传）仍未覆盖的区间，晚归缓存还能补。
      const recordGaps = gapIntervals(
        mergeIntervals(this.frames
          .filter(record => record.line === line)
          .map(record => clipIntervals([record.period], from, to)).flat()),
        from, to,
      );
      audit.lines[line] = {
        required,
        // 尚未结束的班次：记录缺区仍可由晚归缓存补齐。
        openRecordGaps: expired ? [] : recordGaps,
        backfillAlreadyReceivedMs: detail.backfillCoveredMs,
        realtimeShortfalls: detail.shortfalls,
        // 班次结束后：实时承诺窗口关闭，缺区永久错过；补传只能补记录，不能追溯修复承诺。
        commitmentExpired: expired,
        permanentlyMissed: expired
          ? detail.shortfalls.map(item => ({ ...item, note: '实时承诺不可追溯修复' }))
          : [],
      };
    }
    return audit;
  }

  listFrames() {
    return this.frames;
  }
}

// 给定每台车的区间并集，计算时间轴上活跃车数低于 required 的片段。
function countCoverage(perVehicleIntervals, from, to, required) {
  const boundaries = new Set([from, to]);
  for (const intervals of perVehicleIntervals) {
    for (const [start, end] of intervals) {
      boundaries.add(Math.max(from, Math.min(to, start)));
      boundaries.add(Math.max(from, Math.min(to, end)));
    }
  }
  const points = [...boundaries].sort((a, b) => a - b);
  const shortfalls = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const [start, end] = [points[i], points[i + 1]];
    if (end <= start) {
      continue;
    }
    const active = perVehicleIntervals.filter(intervals => intervals
      .some(([a, b]) => a < end && b > start)).length;
    if (active < required) {
      shortfalls.push({ interval: [start, end], active, required });
    }
  }
  return { shortfalls };
}
