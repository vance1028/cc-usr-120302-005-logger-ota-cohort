#!/usr/bin/env node
// 设备侧分组入口：仅暴露设备相关子命令，转发到 bin/ota.mjs
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const allowed = new Set(['push', 'download', 'interrupt', 'install', 'unknown', 'trial', 'self-check', 'confirm', 'fail-boot', 'reboot', 'reconcile', 'health']);
const args = process.argv.slice(2);
const command = args[0];
if (!allowed.has(command)) {
  process.stderr.write(`设备侧不支持子命令：${command ?? '(空)'}\n允许：${[...allowed].join('、')}\n`);
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const result = spawnSync(process.execPath, [resolve(here, 'ota.mjs'), ...args], { stdio: 'inherit' });
process.exit(result.status ?? 1);
