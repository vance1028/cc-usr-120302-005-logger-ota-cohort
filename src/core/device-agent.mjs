// 设备侧模拟：下载、写入、试启动、自检与首启失败处置。
// 每个环节都独立核对：下载逐块摘要、启动验签发、自检独立回报。
export class DeviceAgent {
  constructor({ fleet, packageStore, clock }) {
    this.fleet = fleet;
    this.packageStore = packageStore;
    this.clock = clock;
  }

  #attempt(vehicleId, attemptId) {
    const device = this.fleet.getDevice(vehicleId);
    const attempt = device.attempts[attemptId];
    if (!attempt) {
      throw new Error(`设备 ${vehicleId} 没有尝试 ${attemptId}`);
    }
    return { device, attempt };
  }

  // 推送一个块：已持有的块跳过（断点续传/控制端重启后的定位依据）。
  pushPart(vehicleId, attemptId, partId, options = {}) {
    const atMs = options.atMs ?? this.clock.now();
    const { device, attempt } = this.#attempt(vehicleId, attemptId);
    if (attempt.partsHeld.includes(partId)) {
      return { skipped: true, reason: `块 ${partId} 已持有，不重复下载`, held: attempt.partsHeld };
    }
    const data = this.packageStore.readPart(attempt.packageId, partId);
    const check = this.packageStore.verifyPart(attempt.packageId, partId, data);
    if (!check.ok) {
      throw new Error(`下载块核对失败：${check.reason}`);
    }
    const result = this.fleet.recordPart(vehicleId, attemptId, partId, check.bytes, atMs);
    return { ...result, verified: check, held: this.#attempt(vehicleId, attemptId).attempt.partsHeld };
  }

  // 模拟下载中断：已确认的块保留，连接结束。
  interrupt(vehicleId, attemptId, afterPart, options = {}) {
    const atMs = options.atMs ?? this.clock.now();
    return this.fleet.interruptDownload(vehicleId, attemptId, afterPart, atMs);
  }

  // 续传：只推设备尚缺的块，全部到齐后回报下载完成（完成不等于升级完成）。
  resumeDownload(vehicleId, attemptId, options = {}) {
    const atMs = options.atMs ?? this.clock.now();
    const { attempt } = this.#attempt(vehicleId, attemptId);
    const spec = this.packageStore.getPackageSpec(attempt.packageId);
    const trace = [];
    for (const partId of spec.parts) {
      if (!attempt.partsHeld.includes(partId)) {
        trace.push(this.pushPart(vehicleId, attemptId, partId, { atMs }));
      } else {
        trace.push({ skipped: true, reason: `块 ${partId} 已持有` });
      }
    }
    const fresh = this.#attempt(vehicleId, attemptId).attempt;
    const missing = spec.parts.filter(partId => !fresh.partsHeld.includes(partId));
    if (missing.length > 0) {
      return { complete: false, missing, trace };
    }
    const done = this.fleet.completeDownload(vehicleId, attemptId, spec.parts, atMs);
    return { complete: true, event: done.event, partsHeld: fresh.partsHeld, trace };
  }

  // 写入槽位：双槽写非活动槽 B；单槽写 A（整包恢复语义，失败即砖化风险）。
  install(vehicleId, attemptId, options = {}) {
    const atMs = options.atMs ?? this.clock.now();
    const { device, attempt } = this.#attempt(vehicleId, attemptId);
    const spec = this.packageStore.getPackageSpec(attempt.packageId);
    const missing = spec.parts.filter(partId => !attempt.partsHeld.includes(partId));
    if (missing.length > 0) {
      throw new Error(`块未到齐，缺少 ${missing.join('、')}，不能写入`);
    }
    for (const partId of spec.parts) {
      const check = this.packageStore.verifyPart(attempt.packageId, partId,
        this.packageStore.readPart(attempt.packageId, partId));
      if (!check.ok) {
        throw new Error(`写入前块核对失败：${check.reason}`);
      }
    }
    const slot = device.slotsTotal === 2 ? 'B' : 'A';
    return this.fleet.writeSlot(vehicleId, attemptId, slot, atMs);
  }

  // 回报不明：控制端不能据此认定安装成败，必须重新核对设备状态。
  reportInstallUnknown(vehicleId, attemptId, options = {}) {
    const atMs = options.atMs ?? this.clock.now();
    return this.fleet.markInstallUnknown(vehicleId, attemptId, atMs);
  }

  // 试启动：先独立验签发与板型/引导，再回报 trial-boot 与自检状态。
  trialBoot(vehicleId, attemptId, { selfCheck = 'pending', bootId = null } = {}, options = {}) {
    const atMs = options.atMs ?? this.clock.now();
    const { device, attempt } = this.#attempt(vehicleId, attemptId);
    const slot = device.slotsTotal === 2 ? 'B' : 'A';
    const verification = this.packageStore.verifyForBoot(attempt.packageId, {
      boardId: device.board,
      bootVersion: device.bootVersion,
    });
    if (!verification.ok) {
      throw new Error(`试启动被拒：${verification.reason}`);
    }
    const nextBootId = bootId ?? `${device.bootId}-t${Object.keys(device.attempts).length + 1}`;
    const result = this.fleet.trialBoot(vehicleId, attemptId, slot, selfCheck, nextBootId, atMs);
    return { ...result, slot, bootId: nextBootId };
  }

  // 自检独立回报：设备自己核对后上报，与试启动事件分离。
  reportSelfCheck(vehicleId, attemptId, selfCheck, options = {}) {
    const atMs = options.atMs ?? this.clock.now();
    return this.fleet.reportSelfCheck(vehicleId, attemptId, selfCheck, atMs);
  }

  // 自检通过且随后有真实活动：控制端确认首启，升级才算完成。
  confirm(vehicleId, attemptId, options = {}) {
    const atMs = options.atMs ?? this.clock.now();
    const { device, attempt } = this.#attempt(vehicleId, attemptId);
    if (attempt.selfCheck !== 'pass') {
      throw new Error(`自检状态为 ${attempt.selfCheck}，不能确认首启`);
    }
    const slot = device.slotsTotal === 2 ? 'B' : 'A';
    const bootId = attempt.bootId;
    return this.fleet.confirmBoot(vehicleId, attemptId, slot, bootId, atMs);
  }

  // 首启失败处置：双槽本地自动回退到 A；单槽无备用槽，砖化等待现场恢复。
  failFirstBoot(vehicleId, attemptId, { selfCheck = 'fail', reason = '首启自检失败' } = {}, options = {}) {
    const atMs = options.atMs ?? this.clock.now();
    const { device, attempt } = this.#attempt(vehicleId, attemptId);
    const slot = device.slotsTotal === 2 ? 'B' : 'A';
    this.fleet.trialBoot(vehicleId, attemptId, slot, selfCheck,
      attempt.bootId ?? `${device.bootId}-t`, atMs);
    if (device.slotsTotal === 2) {
      return this.fleet.autoRevert(vehicleId, attemptId, slot, selfCheck, reason, atMs);
    }
    return this.fleet.brick(vehicleId, attemptId, slot, selfCheck, reason, atMs);
  }

  reboot(vehicleId, reason = '控制端重启后设备上线', options = {}) {
    const atMs = options.atMs ?? this.clock.now();
    return this.fleet.reboot(vehicleId, reason, atMs);
  }
}
