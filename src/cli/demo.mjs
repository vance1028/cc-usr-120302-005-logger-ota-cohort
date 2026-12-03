import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 端到端演练：独立 .run/demo 目录，固定场景时刻，可反复运行。
// 覆盖登记签发、灰度批次、断点续传、回报不明、重启核对、首启失败的
// 本地回退/现场恢复、班次承诺、备用车承接与晚归缓存补传。
const repoRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const stateDir = `${repoRoot}/.run/demo`;
const cli = resolve(repoRoot, 'bin/ota.mjs');

const steps = [];
function run(label, args, { now, expectFail = false } = {}) {
  const fullArgs = [cli, ...args, '--state', stateDir, '--now', String(now)];
  const proc = spawnSync(process.execPath, fullArgs, { encoding: 'utf8' });
  const ok = proc.status === 0;
  steps.push({ label, args, now, ok, stdout: proc.stdout.trim(), stderr: proc.stderr.trim(), expectFail });
  if (!ok && !expectFail) {
    process.stderr.write(`演练在「${label}」处失败：\n${proc.stderr}\n`);
    process.exit(1);
  }
  if (ok && expectFail) {
    process.stderr.write(`演练在「${label}」处本应失败却成功\n`);
    process.exit(1);
  }
  return proc;
}

function heading(text) {
  steps.push({ heading: text });
}

export function runDemo(flags = {}) {
  if (!flags.keep) {
    rmSync(stateDir, { recursive: true, force: true });
  }
  const t = {
    t0: 1000, t10: 10000, t25: 25000, t30: 30000, t40: 40000, t45: 45000,
    t50: 50000, t55: 55000, t60: 60000, t65: 65000, t70: 70000, t75: 75000,
    t80: 80000, t85: 85000, t90: 90000, t95: 95000, t100: 100000, t105: 105000,
    t110: 110000, t115: 115000, t120: 120000, t130: 130000, t140: 140000,
    t150: 150000, t160: 160000, t200: 200000, t230: 230000,
  };

  heading('一、固件登记与签发（登记、签发、写入、自检各自独立）');
  run('生成签发密钥', ['keygen'], { now: t.t0 });
  run('登记 r41（L2 双槽包）', ['register', 'r41'], { now: t.t0 });
  run('登记 r40-recovery（L1 整包恢复包）', ['register', 'r40-recovery'], { now: t.t0 });
  run('登记 r39 与 r40 基线', ['register', 'r39'], { now: t.t0 });
  run('登记 r40 基线包', ['register', 'r40'], { now: t.t0 });
  run('未签发时验签应失败', ['verify-pkg', 'r41', '--board', 'L2'], { now: t.t0, expectFail: true });
  run('签发 r41', ['sign', 'r41'], { now: t.t0 });
  run('签发 r40-recovery', ['sign', 'r40-recovery'], { now: t.t0 });
  run('签发 r39', ['sign', 'r39'], { now: t.t0 });
  run('签发 r40', ['sign', 'r40'], { now: t.t0 });
  run('r41 不允许 L1 板型', ['verify-pkg', 'r41', '--board', 'L1', '--boot', '2.7'], { now: t.t0, expectFail: true });

  heading('二、场景初始化与灰度计划');
  run('按台账初始化五台车', ['init'], { now: t.t10 });
  run('早班窗口前的准入预演', ['plan', 'r41'], { now: t.t25 });
  run('west 线同时装两台会跌破最低数，预演应拒绝该组合', [
    'cohort', 'r41', '--vehicles', 'van-12,van-31', '--window', '30000,110000',
  ], { now: t.t25, expectFail: true });

  heading('三、第一批：van-12 双槽升级，含下载中断与回报不明');
  run('建立 van-12 批次', [
    'cohort', 'r41', '--vehicles', 'van-12', '--window', '30000,110000',
  ], { now: t.t30 });
  const cohorts = JSON.parse(run('查看批次', ['cohorts', '--json'], { now: t.t30 }).stdout);
  const van12Attempt = cohorts[0].attemptIds['van-12'];
  run('推送 p0', ['push', '--vehicle', 'van-12', '--attempt', van12Attempt, '--part', 'p0'], { now: t.t40 });
  run('重复推送 p0 被幂等跳过', ['push', '--vehicle', 'van-12', '--attempt', van12Attempt, '--part', 'p0'], { now: t.t40 });
  run('下载中断', ['interrupt', '--vehicle', 'van-12', '--attempt', van12Attempt, '--after', 'p0'], { now: t.t45 });
  run('客服重复发起同一批次（幂等）', [
    'cohort', 'r41', '--vehicles', 'van-12', '--window', '30000,110000',
  ], { now: t.t45 });
  run('续传到齐', ['download', '--vehicle', 'van-12', '--attempt', van12Attempt], { now: t.t50 });
  run('安装结果回报不明', ['unknown', '--vehicle', 'van-12', '--attempt', van12Attempt], { now: t.t55 });
  run('控制端核对设备实况', ['reconcile'], { now: t.t55 });
  run('写入 B 槽', ['install', '--vehicle', 'van-12', '--attempt', van12Attempt], { now: t.t60 });
  run('试启动（自检待定）', ['trial', '--vehicle', 'van-12', '--attempt', van12Attempt], { now: t.t65 });
  run('自检未通过时确认应被拒', ['confirm', '--vehicle', 'van-12', '--attempt', van12Attempt], { now: t.t65, expectFail: true });
  run('设备独立回报自检通过', ['self-check', '--vehicle', 'van-12', '--attempt', van12Attempt, '--self-check', 'pass'], { now: t.t70 });
  run('首启确认，升级完成', ['confirm', '--vehicle', 'van-12', '--attempt', van12Attempt], { now: t.t75 });
  run('对已运行 r41 的车重复建批次应被拒', [
    'cohort', 'r41', '--vehicles', 'van-12', '--window', '80000,110000',
  ], { now: t.t80, expectFail: true });

  heading('四、采集连续性：旧编码可识别、班次承诺与备用车承接');
  run('van-31 以旧版 v1 编码持续供给 west（早班全程）', [
    'emit', '--vehicle', 'van-31', '--line', 'west', '--period', '20000,125000',
  ], { now: t.t55 });
  run('van-14 以 v1 编码供给 west（砖化前的在岗区间）', [
    'emit', '--vehicle', 'van-14', '--line', 'west', '--period', '20000,92000',
  ], { now: t.t60 });
  run('van-21 供给 east（早班全程）', [
    'emit', '--vehicle', 'van-21', '--line', 'east', '--period', '20000,125000',
  ], { now: t.t60 });
  run('van-12 升级后以 v2 编码继续供给 west', [
    'emit', '--vehicle', 'van-12', '--line', 'west', '--period', '76000,125000',
  ], { now: t.t90 });
  run('砖化前早班承诺满足（west 最低 2 台）', ['coverage', '--shift', 'morning'], { now: t.t90 });

  heading('五、第二批：van-14 单槽首启失败，进入现场恢复');
  run('建立 van-14 整包恢复批次', [
    'cohort', 'r40-recovery', '--vehicles', 'van-14', '--window', '80000,108000',
  ], { now: t.t80 });
  const cohorts2 = JSON.parse(run('查看批次', ['cohorts', '--json'], { now: t.t80 }).stdout);
  const van14Attempt = cohorts2.find(item => item.packageId === 'r40-recovery').attemptIds['van-14'];
  run('van-14 三块续传到齐', ['download', '--vehicle', 'van-14', '--attempt', van14Attempt], { now: t.t85 });
  run('van-14 写入 A 槽', ['install', '--vehicle', 'van-14', '--attempt', van14Attempt], { now: t.t90 });
  run('van-14 首启失败（单槽砖化）', ['fail-boot', '--vehicle', 'van-14', '--attempt', van14Attempt], { now: t.t95 });
  run('van-14 砖化后遥测被拒', [
    'emit', '--vehicle', 'van-14', '--line', 'west', '--period', '96000,105000',
  ], { now: t.t100, expectFail: true });
  run('砖化后 west 承诺出现缺口', ['coverage', '--shift', 'morning'], { now: t.t100 });
  run('评估 van-14 失去观测后的承接选项', ['takeover', '--shift', 'morning', '--lost', 'van-14'], { now: t.t100 });
  run('备用车 van-33 承接 west', ['substitute', '--vehicle', 'van-33', '--line', 'west', '--shift', 'morning'], { now: t.t100 });
  run('van-33 开始持续供给 west（补足 van-14 砖化后的全程缺口）', [
    'emit', '--vehicle', 'van-33', '--line', 'west', '--period', '20000,125000',
  ], { now: t.t105 });
  run('承接后早班 west 恢复满足（van-31 + van-33）', ['coverage', '--shift', 'morning'], { now: t.t120 });

  heading('六、维修窗口与恢复优先级');
  run('恢复队列与优先级（van-14 影响当前班次，分数最高）', ['recovery'], { now: t.t105 });
  run('van-14 排入预留维修窗口', ['garage', '--vehicle', 'van-14', '--slot', '110000,130000'], { now: t.t105 });
  run('非预留窗口应被拒', ['garage', '--vehicle', 'van-14', '--slot', '130000,140000'], { now: t.t105, expectFail: true });
  run('窗口内现场整包恢复', ['recover', '--vehicle', 'van-14', '--package', 'r40-recovery'], { now: t.t115 });
  run('恢复后 van-14 重新供给', [
    'emit', '--vehicle', 'van-14', '--line', 'west', '--period', '116000,125000',
  ], { now: t.t120 });
  run('释放备用车', ['release-substitute', '--vehicle', 'van-33'], { now: t.t130 });

  heading('七、控制端重启核对与晚归缓存');
  run('控制端重启后重新核对全部设备', ['reconcile'], { now: t.t140 });
  run('下一批候选（van-21/van-31 仍可启动 r41）', ['next-batch', 'r41'], { now: t.t140 });
  run('班中审计：west 存在 van-12 安装窗口的记录缺口，晚归缓存仍可补齐', ['backfill', '--shift', 'morning'], { now: t.t100 });
  run('晚归缓存：van-12 补传自己在安装窗口内缺失的区间', [
    'emit', '--vehicle', 'van-12', '--line', 'west', '--period', '60000,76000', '--mode', 'backfill',
  ], { now: t.t120 });
  run('补传后审计：记录缺口补齐，但实时承诺缺区不受补传影响', ['backfill', '--shift', 'morning'], { now: t.t120 });
  run('早班结束后审计：实时承诺缺口永久错过，只保留补传记录', ['backfill', '--shift', 'morning'], { now: t.t130 });
  run('中班 van-12/van-21 全程持续供给', [
    'emit', '--vehicle', 'van-12', '--line', 'west', '--period', '125000,240000',
  ], { now: t.t150 });
  run('中班 east 全程供给', [
    'emit', '--vehicle', 'van-21', '--line', 'east', '--period', '125000,240000',
  ], { now: t.t150 });
  run('中班承诺核算（满足）', ['coverage', '--shift', 'midday'], { now: t.t200 });

  heading('七之二、双槽设备首启失败：本地自动回退，不占维修窗口');
  run('建立 van-31 的 r41 批次（双槽 L2）', [
    'cohort', 'r41', '--vehicles', 'van-31', '--window', '150000,200000',
  ], { now: t.t150 });
  const cohorts3 = JSON.parse(run('查看批次', ['cohorts', '--json'], { now: t.t150 }).stdout);
  const van31Cohort = cohorts3.find(item => item.packageId === 'r41'
    && item.vehicles.length === 1 && item.vehicles[0].vehicleId === 'van-31');
  const van31Attempt = van31Cohort.attemptIds['van-31'];
  run('van-31 下载并写入 B 槽', ['download', '--vehicle', 'van-31', '--attempt', van31Attempt], { now: t.t160 });
  run('van-31 写入 B 槽', ['install', '--vehicle', 'van-31', '--attempt', van31Attempt], { now: t.t160 });
  run('van-31 首启失败，双槽自动回退到 A（r40）', [
    'fail-boot', '--vehicle', 'van-31', '--attempt', van31Attempt, '--reason', 'B 槽内核自检失败',
  ], { now: t.t160 });
  run('恢复队列：van-31 为 local 已自动解决，不进维修排期', ['recovery'], { now: t.t160 });
  run('van-31 回退后仍以旧版 v1 编码继续供数', [
    'emit', '--vehicle', 'van-31', '--line', 'west', '--period', '160000,180000',
  ], { now: t.t200 });
  run('回退车辆仍可重新进入下一批候选', ['next-batch', 'r41'], { now: t.t200 });

  heading('八、采集原件复放：封装重传去重与 v1/v2 同识别');
  run('摄入既有 capture.ndjson', ['ingest-capture', 'fixtures/capture.ndjson'], { now: t.t200 });
  run('再次复放应全部去重', ['ingest-capture', 'fixtures/capture.ndjson'], { now: t.t200 });

  heading('九、首启待确认统计（下载成功不等于升级完成）');
  run('当前无待确认车辆', ['pending'], { now: t.t230 });

  printNarration(flags);
}

function printNarration(flags) {
  if (flags.quiet) {
    return;
  }
  process.stdout.write('\n================ 演练记录 ================\n');
  for (const step of steps) {
    if (step.heading) {
      process.stdout.write(`\n## ${step.heading}\n`);
      continue;
    }
    const tag = step.expectFail ? '（预期失败）' : '';
    process.stdout.write(`\n[${step.now}] ${step.label}${tag}\n`);
    if (step.stdout) {
      process.stdout.write(`${indent(step.stdout)}\n`);
    }
    if (step.stderr) {
      process.stdout.write(`${indent(step.stderr)}\n`);
    }
  }
  process.stdout.write('\n演练完成。状态保留在 .run/demo，可运行 reconcile / coverage 继续查询。\n');
}

function indent(text) {
  return text.split('\n').map(line => `  ${line}`).join('\n');
}
