#!/usr/bin/env node
// 采集消费者分组入口：转发到 bin/ota.mjs
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const allowed = new Set(['ingest-capture', 'emit', 'coverage', 'backfill', 'takeover', 'frames']);
const args = process.argv.slice(2);
const command = args[0];
if (!allowed.has(command)) {
  process.stderr.write(`采集侧不支持子命令：${command ?? '(空)'}\n允许：${[...allowed].join('、')}\n`);
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const result = spawnSync(process.execPath, [resolve(here, 'ota.mjs'), ...args], { stdio: 'inherit' });
process.exit(result.status ?? 1);
