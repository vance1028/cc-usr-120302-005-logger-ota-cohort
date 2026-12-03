import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { Clock } from '../lib/clock.mjs';
import { PackageStore } from '../core/package-store.mjs';
import { FleetStore } from '../core/fleet-store.mjs';
import { ConsumerStore } from '../core/consumer-store.mjs';
import { Planner } from '../core/planner.mjs';
import { DeviceAgent } from '../core/device-agent.mjs';

// 统一装配：状态目录、固件资料、事件台账、消费者、计划器、设备代理。
export function parseFlags(argv, schema = {}) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      flags._.push(token);
    }
  }
  for (const [key, def] of Object.entries(schema)) {
    if (flags[key] === undefined) {
      flags[key] = def;
    }
  }
  return flags;
}

export function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function printLine(text) {
  process.stdout.write(`${text}\n`);
}

export function fail(message) {
  process.stderr.write(`错误：${message}\n`);
  process.exitCode = 1;
}

export function loadContext(flags = {}) {
  const repoRoot = resolve(flags.repo ?? new URL('../../', import.meta.url).pathname);
  const stateDir = resolve(flags.state ?? `${repoRoot}/.run/demo`);
  const profilesPath = resolve(flags.profiles ?? `${repoRoot}/fixtures/profiles.json`);
  const manifestPath = resolve(flags.manifest ?? `${repoRoot}/fixtures/package-manifest.json`);
  const keyPath = resolve(flags.key ?? `${stateDir}/keys/ed25519.json`);
  const clock = new Clock(flags.now !== undefined ? Number(flags.now) : null);
  const packageStore = new PackageStore({ root: repoRoot, profilesPath, manifestPath, keyPath });
  const fleet = new FleetStore(stateDir);
  const profiles = JSON.parse(readFileSync(profilesPath, 'utf8'));
  const consumer = new ConsumerStore(`${stateDir}/consumer`, profiles, {
    backfillLagMs: profiles.service.backfillLagMs ?? 10000,
  });
  const planner = new Planner(fleet, packageStore);
  const agent = new DeviceAgent({ fleet, packageStore, clock });
  return { repoRoot, stateDir, profilesPath, profiles, clock, packageStore, fleet, consumer, planner, agent };
}
