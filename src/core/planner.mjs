import { overlaps } from '../lib/intervals.mjs';
import { UNCONFIRMED_STATUSES } from './fleet-store.mjs';

// 灰度计划器：所有判断只依赖台账与当前事件状态，不产生副作用。
export class Planner {
  constructor(fleet, packageStore) {
    this.fleet = fleet;
    this.packageStore = packageStore;
  }

  get profiles() {
    return this.fleet.profiles;
  }

  // 当前班次内哪些车辆可以进入安装。pendingVehicles 是本次拟同时安装的车，
  // 计算线路剩余实时车数时必须把它们一并扣除。
  eligibleVehicles(packageId, atMs, pendingVehicles = []) {
    const spec = this.profiles.packages[packageId];
    const shift = this.#shiftAt(atMs);
    const pending = new Set(pendingVehicles);
    const result = [];
    for (const device of Object.values(this.fleet.state.devices)) {
      const reasons = [];
      if (!spec.boards.includes(device.board)) {
        reasons.push(`板型 ${device.board} 不在允许列表`);
      }
      if (device.bricked) {
        reasons.push('设备已砖化，等待恢复');
      }
      if (device.pendingCohort) {
        reasons.push(`已有进行中批次 ${device.pendingCohort}`);
      }
      if (device.activeVersion === packageId) {
        reasons.push(`已运行 ${packageId}`);
      }
      const bootOk = this.packageStore.verifyForBoot(packageId, {
        boardId: device.board,
        bootVersion: device.bootVersion,
      });
      if (!bootOk.ok) {
        reasons.push(bootOk.reason);
      }
      const commitment = shift ? this.#commitmentImpact(device, shift, pending) : null;
      if (commitment?.blocks) {
        reasons.push(commitment.reason);
      }
      result.push({
        vehicleId: device.vehicleId,
        line: device.assignedLine ?? device.line,
        board: device.board,
        eligible: reasons.length === 0,
        reasons,
        revertMode: device.revertMode,
      });
    }
    return result.sort((a, b) => a.vehicleId.localeCompare(b.vehicleId));
  }

  #shiftAt(atMs) {
    return this.profiles.service.shifts.find(shift => overlaps([atMs, atMs + 1], shift.interval)) ?? null;
  }

  // 停运影响：安装窗口内设备不供遥测；若线路实时车数会跌破最低数则阻断，
  // 除非有可承接的备用车。pending 为本批次拟同时停运的其他车。
  #commitmentImpact(device, shift, pending = new Set()) {
    const line = device.assignedLine ?? device.line;
    if (line === null) {
      return { blocks: false };
    }
    const required = shift.minByLine[line] ?? 0;
    if (required === 0) {
      return { blocks: false };
    }
    const peers = Object.values(this.fleet.state.devices)
      .filter(other => other.vehicleId !== device.vehicleId)
      .filter(other => (other.assignedLine ?? other.line) === line)
      .filter(other => !other.bricked && !other.pendingCohort && !pending.has(other.vehicleId));
    if (peers.length >= required) {
      return { blocks: false, remainingPeers: peers.map(item => item.vehicleId) };
    }
    const substitute = this.availableSubstitutes(line, shift);
    if (peers.length + substitute.length >= required) {
      return { blocks: false, substituteNeeded: substitute };
    }
    return {
      blocks: true,
      reason: `线路 ${line} 在班次 ${shift.id} 安装后仅剩 ${peers.length} 台实时车，低于最低 ${required}，且无备用车承接`,
    };
  }

  availableSubstitutes(line, shift) {
    const [shiftStart] = shift.interval;
    return Object.values(this.fleet.state.devices)
      .filter(device => device.line === null && !device.bricked && !device.assignedLine)
      .filter(device => (this.profiles.vehicles[device.vehicleId].eligibleSubstitute ?? []).includes(line))
      .filter(device => (this.profiles.vehicles[device.vehicleId].readyAtMs ?? 0) <= shiftStart)
      .map(device => device.vehicleId)
      .sort();
  }

  // 流量预算：窗口内只下载设备尚缺的块，累计字节不得超过 bytesPerWindow。
  planTraffic(packageId, vehicles, window) {
    const spec = this.profiles.packages[packageId];
    const budget = this.profiles.service.bytesPerWindow;
    let planned = 0;
    const perVehicle = [];
    for (const vehicleId of vehicles) {
      const device = this.fleet.getDevice(vehicleId);
      const held = this.#heldParts(vehicleId, packageId);
      const missing = spec.parts.filter(partId => !held.includes(partId));
      const bytes = missing.reduce((sum, partId) => sum + this.packageStore.partSize(packageId, partId), 0);
      planned += bytes;
      perVehicle.push({ vehicleId, held, missing, bytes });
    }
    return {
      withinBudget: planned <= budget,
      budgetBytes: budget,
      plannedBytes: planned,
      window,
      perVehicle,
    };
  }

  #heldParts(vehicleId, packageId) {
    const device = this.fleet.getDevice(vehicleId);
    const held = new Set();
    for (const attempt of Object.values(device.attempts)) {
      if (attempt.packageId === packageId) {
        for (const partId of attempt.partsHeld) {
          held.add(partId);
        }
      }
    }
    return [...held];
  }

  // 单槽设备需要现场恢复：只要台账还有预留维修窗口容量即可（窗口可晚于下载窗口）。
  garageCapacityFor(vehicles, window) {
    const needed = vehicles.filter(vehicleId => this.fleet.getDevice(vehicleId).slotsTotal === 1);
    const slots = this.profiles.service.garageSlots;
    const used = new Set(this.fleet.garageSchedule()
      .filter(item => item.status === 'scheduled')
      .map(item => item.slot.join('-')));
    const freeSlots = slots.filter(slot => !used.has(slot.join('-')));
    return {
      garageVehicles: needed,
      slotCount: freeSlots.length,
      feasible: needed.length <= freeSlots.length,
      slots: freeSlots,
      window,
    };
  }

  // 下一批还可启动哪些车：排除已确认、已砖化与有未确认尝试的车。
  nextBatchCandidates(packageId, atMs) {
    const eligible = this.eligibleVehicles(packageId, atMs, []);
    return eligible.map(item => {
      const device = this.fleet.getDevice(item.vehicleId);
      const openAttempts = Object.values(device.attempts)
        .filter(attempt => attempt.packageId === packageId && UNCONFIRMED_STATUSES.has(attempt.status));
      return {
        ...item,
        openAttempt: openAttempts[0]?.attemptId ?? null,
        canStart: item.eligible && openAttempts.length === 0,
      };
    });
  }

  // 恢复优先级：先救影响当前班次承诺的车；同级时单槽现场恢复按维修窗口排序，
  // 双槽本地回退不占现场资源，可立即消化。
  recoveryPriority(atMs) {
    const shift = this.#shiftAt(atMs);
    const queue = this.fleet.recoveryQueue();
    return queue.filter(item => !item.resolved).map(item => {
      const device = this.fleet.getDevice(item.vehicleId);
      // 砖化车完全失去观测，先给基础分；本地可自动回退的设备处置成本更低。
      let score = device.bricked ? 30 : 10;
      const impacts = [];
      if (shift) {
        const line = device.assignedLine ?? device.line;
        if (line !== null && shift.minByLine[line] !== undefined) {
          const active = Object.values(this.fleet.state.devices)
            .filter(other => !other.bricked && (other.assignedLine ?? other.line) === line).length;
          if (active < shift.minByLine[line]) {
            score += 100;
            impacts.push(`班次 ${shift.id} 线路 ${line} 实时车 ${active} < 最低 ${shift.minByLine[line]}`);
          }
        }
      }
      if (item.mode === 'local') {
        score += 40; // 可自动返回，资源成本低
      }
      const garage = this.fleet.garageSchedule()
        .find(scheduled => scheduled.vehicleId === item.vehicleId && scheduled.status === 'scheduled');
      if (garage) {
        score += 20;
      }
      return { ...item, score, impacts, garageSlot: garage?.slot ?? null };
    }).sort((a, b) => b.score - a.score || a.vehicleId.localeCompare(b.vehicleId));
  }

  // 不同班次缺口：汇总每个班次每条线路的承诺缺口，供恢复排序参考。
  shiftGaps(consumer, nowMs) {
    return this.profiles.service.shifts.map(shift => {
      const report = consumer.evaluateShift(shift.id, { nowMs });
      return {
        shiftId: shift.id,
        interval: shift.interval,
        met: report.met,
        lines: Object.entries(report.lines)
          .filter(([, line]) => !line.met)
          .map(([line, detail]) => ({ line, shortfalls: detail.shortfalls })),
      };
    });
  }
}
