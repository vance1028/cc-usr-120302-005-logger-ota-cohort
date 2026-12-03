#!/usr/bin/env node
// 统一入口：node bin/ota.mjs <子命令> [参数]
// 也可通过 bin/fleet.mjs / bin/device.mjs / bin/consumer.mjs 使用分组别名。
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fail, loadContext, parseFlags, printJson, printLine } from '../src/cli/context.mjs';
import { runDemo } from '../src/cli/demo.mjs';
import { readCapture } from '../tools/read-capture.mjs';
import { encodeTelemetry } from '../src/lib/wire-codec.mjs';
import { stableId } from '../src/lib/util.mjs';

const HELP = `
车载记录终端灰度升级 — 本地演练入口

用法：
  node bin/ota.mjs <子命令> [--state 目录] [--now 毫秒] [--json]

固件登记：
  keygen                       生成/复用 Ed25519 签发密钥
  register <包>                逐块核对摘要并登记升级包
  sign <包>                    对已登记包签发
  verify-pkg <包>              按板型与引导版本验签发
  packages                     列出登记册

场景与计划：
  init                         按 profiles.json 初始化车辆与基线槽位
  reset                        清空状态目录（重新组一批）
  plan <包> [--vehicles a,b]   准入、流量预算与维修窗口容量预演
  cohort <包> --vehicles a,b --window 起,止
                               建立灰度批次（重复请求幂等）
  cohorts                      列出批次
  next-batch <包>              下一批还可启动哪些车
  pending                      首启待确认的车辆
  recovery                     恢复队列与优先级
  garage --vehicle v --slot 起,止
                               安排现场恢复窗口
  reconcile                    控制端重启后核对片段与活动版本
  substitute --vehicle v --line 线 [--shift 班次]
                               指派备用车承接线路
  release-substitute --vehicle v

设备侧：
  push --vehicle v --attempt id --part p0      推送单个块（逐块核对）
  download --vehicle v --attempt id            续传到齐并回报下载完成
  interrupt --vehicle v --attempt id [--after p0]
  install --vehicle v --attempt id             写入槽位
  unknown --vehicle v --attempt id             安装结果回报不明
  trial --vehicle v --attempt id [--self-check pass|fail|pending]
  self-check --vehicle v --attempt id --self-check pass|fail
                               自检独立回报（与试启动分离）
  confirm --vehicle v --attempt id             首启确认（自检通过后）
  fail-boot --vehicle v --attempt id [--reason 说明]
  reboot --vehicle v [--reason 说明]
  recover --vehicle v --package 包             现场整包恢复
  health [--vehicle v]

采集侧：
  ingest-capture <ndjson>      按封装采集文件摄入（v1/v2 同识别、重传去重）
  emit --vehicle v --line 线 --period 起,止 [--mode realtime|backfill]
  coverage --shift 班次        班次承诺是否满足、缺区与承接
  backfill --shift 班次        晚归缓存可补区与永久错过的实时承诺
  takeover --shift 班次 --lost v
  frames                       列出已归一化遥测帧

演练：
  demo                         端到端全流程（独立 .run/demo 目录，可反复运行）
`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') {
    printLine(HELP.trim());
    return;
  }
  if (command === 'demo') {
    await runDemo(parseFlags(rest));
    return;
  }
  const flags = parseFlags(rest);
  const ctx = loadContext(flags);
  const handler = commands[command];
  if (!handler) {
    fail(`未知子命令 ${command}，使用 --help 查看用法`);
    return;
  }
  await handler(flags, ctx);
}

const list = value => String(value).split(',').map(item => item.trim()).filter(Boolean);
const pair = value => list(value).map(Number);

const commands = {
  keygen: (flags, ctx) => {
    const pair = ctx.packageStore.ensureKeys();
    printLine(flags.json ? '' : `签发密钥就绪：${ctx.packageStore.keyPath}`);
    if (flags.json) {
      printJson({ alg: pair.alg, keyPath: ctx.packageStore.keyPath });
    }
  },

  register: (flags, ctx) => {
    const packageId = flags._[0];
    const record = ctx.packageStore.register(packageId);
    printLine(flags.json ? '' : `已登记 ${packageId}：${Object.keys(record.parts).join('、')}（未签发）`);
    if (flags.json) {
      printJson(record);
    }
  },

  sign: (flags, ctx) => {
    const packageId = flags._[0];
    const record = ctx.packageStore.sign(packageId);
    printLine(flags.json ? '' : `已签发 ${packageId}，签名长度 ${record.signature.length}`);
    if (flags.json) {
      printJson({ packageId, signature: record.signature });
    }
  },

  'verify-pkg': (flags, ctx) => {
    const packageId = flags._[0];
    const vehicle = ctx.fleet.listVehicles().includes(flags.vehicle)
      ? ctx.fleet.getDevice(flags.vehicle)
      : null;
    const result = ctx.packageStore.verifyForBoot(packageId, {
      boardId: flags.board ?? vehicle?.board,
      bootVersion: flags.boot ?? vehicle?.bootVersion ?? ctx.profiles.boards[flags.board]?.boot,
    });
    if (flags.json) {
      printJson(result);
    } else {
      printLine(result.ok ? `验签通过：${packageId} 可在板型 ${flags.board ?? vehicle?.board} 试启动` : `验签失败：${result.reason}`);
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
  },

  packages: (flags, ctx) => {
    const records = ctx.packageStore.listRegistry();
    if (flags.json) {
      printJson(records);
    } else {
      for (const record of records) {
        printLine(`${record.packageId.padEnd(14)} 板型 ${record.boards.join('/')} 引导>=${record.minimumBoot} 块 ${record.parts.join(',')} ${record.signed ? '已签发' : '未签发'}`);
      }
      if (records.length === 0) {
        printLine('登记册为空，先运行 register。');
      }
    }
  },

  init: (flags, ctx) => {
    const result = ctx.fleet.init(ctx.profiles, ctx.clock.now());
    ctx.fleet.persist();
    printLine(flags.json ? '' : `场景初始化：${result.result?.join('、')}`);
    if (flags.json) {
      printJson(result);
    }
  },

  reset: (flags, ctx) => {
    ctx.fleet.journal.reset();
    for (const suffix of ['/consumer/telemetry.ndjson']) {
      const file = resolve(ctx.stateDir + suffix);
      if (existsSync(file)) {
        rmSync(file);
      }
    }
    printLine(`状态目录已清空：${ctx.stateDir}`);
  },

  plan: (flags, ctx) => {
    const packageId = flags._[0];
    const atMs = ctx.clock.now();
    const eligible = ctx.planner.eligibleVehicles(packageId, atMs);
    const vehicles = flags.vehicles ? list(flags.vehicles) : eligible.filter(item => item.eligible).map(item => item.vehicleId);
    const traffic = ctx.planner.planTraffic(packageId, vehicles, flags.window ? pair(flags.window) : [atMs, atMs + 30000]);
    const garage = ctx.planner.garageCapacityFor(vehicles, flags.window ? pair(flags.window) : [atMs, atMs + 30000]);
    if (flags.json) {
      printJson({ eligible, traffic, garage });
    } else {
      printLine(`包 ${packageId} 准入：`);
      for (const item of eligible) {
        printLine(`  ${item.eligible ? '✓' : '✗'} ${item.vehicleId}（${item.board}/${item.revertMode}）${item.eligible ? '' : `：${item.reasons.join('；')}`}`);
      }
      printLine(`流量：计划 ${traffic.plannedBytes}B / 预算 ${traffic.budgetBytes}B，${traffic.withinBudget ? '在预算内' : '超预算'}`);
      printLine(`维修窗口：现场恢复车 ${garage.garageVehicles.join('、') || '无'}，可用窗口 ${garage.slotCount} 个，${garage.feasible ? '容量足够' : '容量不足'}`);
    }
  },

  cohort: (flags, ctx) => {
    const packageId = flags._[0];
    const vehicles = list(flags.vehicles);
    const window = pair(flags.window);
    const commandId = stableId('cmd-cohort', [packageId, vehicles.slice().sort().join(','), window.join('-')]);
    // 幂等优先：客服再次发起同一批次时，直接回放既有批次，不重复安装。
    const existing = ctx.fleet.journal.dedupe(commandId);
    if (existing) {
      const cohort = ctx.fleet.cohort(existing.payload.cohortId);
      printLine(flags.json ? '' : `批次 ${cohort.cohortId}：重复请求已幂等忽略，未产生新安装`);
      if (flags.json) {
        printJson({ deduped: true, cohort });
      }
      return;
    }
    // 准入：板型/引导/签发、班次承诺与备用车承接。
    const eligibility = ctx.planner.eligibleVehicles(packageId, window[0], vehicles);
    const blocked = eligibility
      .filter(item => vehicles.includes(item.vehicleId) && !item.eligible)
      .map(item => `${item.vehicleId}（${item.reasons.join('；')}）`);
    if (blocked.length > 0) {
      throw new Error(`批次被准入拦截：${blocked.join('；')}`);
    }
    const traffic = ctx.planner.planTraffic(packageId, vehicles, window);
    if (!traffic.withinBudget) {
      throw new Error(`窗口流量 ${traffic.plannedBytes}B 超过预算 ${traffic.budgetBytes}B，请缩小批次或换窗口`);
    }
    const garage = ctx.planner.garageCapacityFor(vehicles, window);
    if (!garage.feasible) {
      throw new Error(`单槽现场恢复需要 ${garage.garageVehicles.length} 个维修窗口，仅 ${garage.slotCount} 个可用`);
    }
    const result = ctx.fleet.createCohort({
      packageId,
      vehicles,
      window,
      trafficBudgetBytes: traffic.budgetBytes,
    }, ctx.clock.now());
    printLine(flags.json ? '' : `批次 ${result.result.cohortId}：${vehicles.join('、')} → ${packageId}（${result.deduped ? '重复请求已幂等忽略' : '已建立'}）`);
    if (flags.json) {
      printJson({ deduped: result.deduped, cohort: result.result });
    }
  },

  cohorts: (flags, ctx) => {
    const cohorts = ctx.fleet.cohorts().map(cohort => ({
      ...cohort,
      vehicles: cohort.vehicles.map(vehicleId => {
        const attemptId = cohort.attemptIds[vehicleId];
        const attempt = ctx.fleet.getDevice(vehicleId).attempts[attemptId];
        return { vehicleId, status: attempt.status, partsHeld: attempt.partsHeld.length, partsTotal: attempt.partsTotal };
      }),
    }));
    if (flags.json) {
      printJson(cohorts);
    } else {
      for (const cohort of cohorts) {
        printLine(`${cohort.cohortId} [${cohort.status}] ${cohort.packageId} 窗口 ${cohort.window.join('-')}`);
        for (const vehicle of cohort.vehicles) {
          printLine(`  - ${vehicle.vehicleId}: ${vehicle.status}（块 ${vehicle.partsHeld}/${vehicle.partsTotal}）`);
        }
      }
    }
  },

  'next-batch': (flags, ctx) => {
    const packageId = flags._[0];
    const candidates = ctx.planner.nextBatchCandidates(packageId, ctx.clock.now());
    if (flags.json) {
      printJson(candidates);
    } else {
      for (const item of candidates) {
        printLine(`${item.canStart ? '可启动' : '暂不可'} ${item.vehicleId}${item.openAttempt ? `（未确认尝试 ${item.openAttempt}）` : ''}${item.eligible ? '' : `：${item.reasons.join('；')}`}`);
      }
    }
  },

  pending: (flags, ctx) => {
    const pending = ctx.fleet.pendingConfirmVehicles();
    if (flags.json) {
      printJson(pending);
    } else if (pending.length === 0) {
      printLine('没有首启待确认车辆。');
    } else {
      for (const item of pending) {
        printLine(`${item.vehicleId} 尝试 ${item.attemptId} 状态 ${item.status}（包 ${item.packageId}）——下载成功不等于升级完成`);
      }
    }
  },

  recovery: (flags, ctx) => {
    const queue = ctx.planner.recoveryPriority(ctx.clock.now());
    const garage = ctx.fleet.garageSchedule();
    if (flags.json) {
      printJson({ queue, garage });
    } else {
      printLine('恢复优先级：');
      for (const item of queue) {
        printLine(`  分数 ${item.score} ${item.vehicleId} [${item.mode}]${item.garageSlot ? ` 窗口 ${item.garageSlot.join('-')}` : ''}${item.impacts.length ? ` 影响：${item.impacts.join('；')}` : ''}`);
      }
      if (queue.length === 0) {
        printLine('  （无待恢复设备）');
      }
      printLine('维修窗口排期：');
      for (const item of garage) {
        printLine(`  ${item.vehicleId} ${item.slot.join('-')} [${item.status}]`);
      }
    }
  },

  garage: (flags, ctx) => {
    const slot = pair(flags.slot);
    const known = ctx.profiles.service.garageSlots.some(([start, end]) => start === slot[0] && end === slot[1]);
    if (!known) {
      throw new Error(`维修窗口 ${slot.join('-')} 不在台账预留窗口内`);
    }
    const result = ctx.fleet.scheduleGarage(flags.vehicle, slot, ctx.clock.now());
    printLine(flags.json ? '' : `已安排 ${flags.vehicle} 现场恢复窗口 ${slot.join('-')}`);
    if (flags.json) {
      printJson(result);
    }
  },

  reconcile: (flags, ctx) => {
    const report = ctx.fleet.reconcileReport();
    if (flags.json) {
      printJson(report);
    } else {
      for (const item of report) {
        printLine(`${item.vehicleId}：活动版本 ${item.activeVersion ?? '无'} 槽 ${item.activeSlot ?? '-'} 启动 ${item.bootId}${item.bricked ? '【砖化】' : ''}`);
        if (item.latestAttempt) {
          printLine(`  最近尝试 ${item.latestAttempt.attemptId} 状态 ${item.latestAttempt.status} 已持块 ${item.latestAttempt.partsHeld.join(',') || '无'}${item.latestAttempt.resultUnknown ? '（回报不明，以设备实况为准）' : ''}`);
        }
      }
    }
  },

  substitute: (flags, ctx) => {
    const result = ctx.fleet.assignSubstitute(flags.vehicle, flags.line, flags.shift ?? null, ctx.clock.now());
    printLine(flags.json ? '' : `备用车 ${flags.vehicle} 承接线路 ${flags.line}`);
    if (flags.json) {
      printJson(result);
    }
  },

  'release-substitute': (flags, ctx) => {
    const result = ctx.fleet.releaseSubstitute(flags.vehicle, ctx.clock.now());
    printLine(flags.json ? '' : `备用车 ${flags.vehicle} 已释放`);
    if (flags.json) {
      printJson(result);
    }
  },

  push: (flags, ctx) => {
    const result = ctx.agent.pushPart(flags.vehicle, flags.attempt, flags.part);
    printLine(flags.json ? '' : `${flags.vehicle} 块 ${flags.part}：${result.skipped ? '已持有跳过' : `逐块核对通过（${result.verified?.sha256.slice(0, 12)}…）`}`);
    if (flags.json) {
      printJson(result);
    }
  },

  download: (flags, ctx) => {
    const result = ctx.agent.resumeDownload(flags.vehicle, flags.attempt);
    printLine(flags.json ? '' : `${flags.vehicle} 下载${result.complete ? '完成（仅代表块到齐）' : `未完成，缺 ${result.missing.join(',')}`}`);
    if (flags.json) {
      printJson(result);
    }
  },

  interrupt: (flags, ctx) => {
    const result = ctx.agent.interrupt(flags.vehicle, flags.attempt, flags.after ?? null);
    printLine(flags.json ? '' : `${flags.vehicle} 下载中断，已持块保留待续传`);
    if (flags.json) {
      printJson(result);
    }
  },

  install: (flags, ctx) => {
    const result = ctx.agent.install(flags.vehicle, flags.attempt);
    printLine(flags.json ? '' : `${flags.vehicle} 已写入槽位，等待试启动确认`);
    if (flags.json) {
      printJson(result);
    }
  },

  unknown: (flags, ctx) => {
    const result = ctx.agent.reportInstallUnknown(flags.vehicle, flags.attempt);
    printLine(flags.json ? '' : `${flags.vehicle} 安装结果回报不明，控制端需 reconcile 核对`);
    if (flags.json) {
      printJson(result);
    }
  },

  trial: (flags, ctx) => {
    const result = ctx.agent.trialBoot(flags.vehicle, flags.attempt, { selfCheck: flags['self-check'] ?? 'pending' });
    printLine(flags.json ? '' : `${flags.vehicle} 试启动于槽 ${result.slot}，自检 ${flags['self-check'] ?? 'pending'}，启动标识 ${result.bootId}`);
    if (flags.json) {
      printJson(result);
    }
  },

  'self-check': (flags, ctx) => {
    const result = ctx.agent.reportSelfCheck(flags.vehicle, flags.attempt, flags['self-check'] ?? 'pass');
    printLine(flags.json ? '' : `${flags.vehicle} 自检回报：${flags['self-check'] ?? 'pass'}`);
    if (flags.json) {
      printJson(result);
    }
  },

  confirm: (flags, ctx) => {
    const result = ctx.agent.confirm(flags.vehicle, flags.attempt);
    printLine(flags.json ? '' : `${flags.vehicle} 首启确认，活动版本切换完成`);
    if (flags.json) {
      printJson(result);
    }
  },

  'fail-boot': (flags, ctx) => {
    const result = ctx.agent.failFirstBoot(flags.vehicle, flags.attempt, { reason: flags.reason ?? '首启自检失败' });
    const device = ctx.fleet.getDevice(flags.vehicle);
    printLine(flags.json ? '' : `${flags.vehicle} 首启失败：${device.slotsTotal === 2 ? '双槽自动回退到 A（本地资源）' : '单槽砖化，进入现场恢复队列'}`);
    if (flags.json) {
      printJson(result);
    }
  },

  reboot: (flags, ctx) => {
    const result = ctx.agent.reboot(flags.vehicle, flags.reason ?? '设备重启');
    printLine(flags.json ? '' : `${flags.vehicle} 已重启上线，批次幂等键仍受保护`);
    if (flags.json) {
      printJson(result);
    }
  },

  recover: (flags, ctx) => {
    const bootId = `boot-${flags.vehicle}-rec`;
    const result = ctx.fleet.garageRecover(flags.vehicle, flags.package, bootId, ctx.clock.now());
    printLine(flags.json ? '' : `${flags.vehicle} 现场整包恢复到 ${flags.package}，启动标识 ${bootId}`);
    if (flags.json) {
      printJson(result);
    }
  },

  health: (flags, ctx) => {
    const vehicles = flags.vehicle ? [flags.vehicle] : ctx.fleet.listVehicles();
    const report = ctx.fleet.reconcileReport().filter(item => vehicles.includes(item.vehicleId));
    printJson(report);
  },

  'ingest-capture': (flags, ctx) => {
    const file = resolve(flags._[0]);
    const envelopes = readCapture(file);
    const results = envelopes.map(envelope => ctx.consumer.ingest(envelope));
    ctx.consumer.setBrickedVehicles(new Set(Object.values(ctx.fleet.state.devices).filter(d => d.bricked).map(d => d.vehicleId)));
    if (flags.json) {
      printJson(results);
    } else {
      for (const [index, result] of results.entries()) {
        printLine(`第 ${index + 1} 封：${result.duplicated ? '重传去重' : result.ignored ? result.reason : `摄入为 ${result.mode}`}`);
      }
    }
  },

  emit: (flags, ctx) => {
    const device = ctx.fleet.getDevice(flags.vehicle);
    if (device.bricked) {
      throw new Error(`设备 ${flags.vehicle} 已砖化，不能供给遥测`);
    }
    const spec = ctx.profiles.packages[device.activeVersion];
    const payload = encodeTelemetry({
      wire: spec.wire,
      line: flags.line,
      period: pair(flags.period),
      tick: ctx.clock.now(),
      fwVersion: device.activeVersion,
      bootId: device.bootId,
    });
    const seq = ctx.consumer.listFrames().filter(frame => frame.source === flags.vehicle).length + 1;
    const result = ctx.consumer.ingestDirect({
      source: flags.vehicle,
      bootId: device.bootId,
      seq,
      observedAtMs: Number(pair(flags.period)[1]),
      receivedAtMs: ctx.clock.now(),
      explicitMode: flags.mode ?? null,
      ...payload,
    });
    printLine(flags.json ? '' : `${flags.vehicle} 以 ${spec.wire} 编码发射 ${flags.line} 区间 ${flags.period}，判定 ${result.mode}`);
    if (flags.json) {
      printJson(result);
    }
  },

  coverage: (flags, ctx) => {
    ctx.consumer.setBrickedVehicles(new Set(Object.values(ctx.fleet.state.devices).filter(d => d.bricked).map(d => d.vehicleId)));
    const report = ctx.consumer.evaluateShift(flags.shift, { nowMs: ctx.clock.now() });
    if (flags.json) {
      printJson(report);
    } else {
      printLine(`班次 ${flags.shift} 承诺${report.met ? '满足' : '未满足'}：`);
      for (const [line, detail] of Object.entries(report.lines)) {
        printLine(`  线路 ${line}：实时车 ${detail.realtimeVehicles.join(',') || '无'} 最低 ${detail.required}，${detail.met ? '达标' : `缺口 ${JSON.stringify(detail.shortfalls)}`}`);
      }
    }
  },

  backfill: (flags, ctx) => {
    const audit = ctx.consumer.backfillAudit(flags.shift, { nowMs: ctx.clock.now() });
    if (flags.json) {
      printJson(audit);
    } else {
      for (const [line, detail] of Object.entries(audit.lines)) {
        const open = detail.openRecordGaps.map(g => g.join('-')).join('、') || '无';
        process.stdout.write(`线路 ${line}：可补记录缺口 ${open}；已收补传 ${detail.backfillAlreadyReceivedMs}ms；`);
        process.stdout.write(detail.commitmentExpired
          ? `实时承诺已关闭，永久缺区 ${detail.permanentlyMissed.length} 段（补传不能追溯修复）\n`
          : '实时承诺窗口仍开放\n');
      }
    }
  },

  takeover: (flags, ctx) => {
    const options = ctx.consumer.takeoverOptions(flags.shift, flags.lost, ctx.fleet);
    if (flags.json) {
      printJson(options);
    } else {
      for (const option of options) {
        printLine(`线路 ${option.line}：${option.feasible ? '可承接' : '无法承接'}（在役 ${option.remaining.join(',') || '无'}，备用 ${(option.substitutes ?? []).join(',') || '无'}，最低 ${option.required}）`);
      }
    }
  },

  frames: (flags, ctx) => {
    printJson(ctx.consumer.listFrames());
  },
};

main().catch(error => {
  fail(error.message);
  if (process.env.OTA_DEBUG) {
    process.stderr.write(`${error.stack}\n`);
  }
});
