import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PackageStore } from '../src/core/package-store.mjs';

const repoRoot = new URL('../', import.meta.url).pathname;

function makeStore() {
  const stateDir = mkdtempSync(join(tmpdir(), 'ota-pkg-'));
  const store = new PackageStore({
    root: repoRoot,
    profilesPath: join(repoRoot, 'fixtures/profiles.json'),
    manifestPath: join(repoRoot, 'fixtures/package-manifest.json'),
    keyPath: join(stateDir, 'keys/ed25519.json'),
  });
  return { store, cleanup: () => rmSync(stateDir, { recursive: true, force: true }) };
}

test('登记逐块核对摘要，篡改字节会被发现', () => {
  const { store, cleanup } = makeStore();
  try {
    const record = store.register('r41');
    assert.deepEqual(Object.keys(record.parts), ['p0', 'p1']);
    assert.equal(record.signature, null);
    const tampered = Buffer.from('wrong-bytes');
    assert.equal(store.verifyPart('r41', 'p0', tampered).ok, false);
    const good = store.readPart('r41', 'p0');
    assert.equal(store.verifyPart('r41', 'p0', good).ok, true);
  } finally {
    cleanup();
  }
});

test('未签发不能启动；签发后板型与引导版本独立校验', () => {
  const { store, cleanup } = makeStore();
  try {
    store.register('r41');
    assert.equal(store.verifyForBoot('r41', { boardId: 'L2', bootVersion: '4.1' }).ok, false);
    store.sign('r41');
    assert.equal(store.verifyForBoot('r41', { boardId: 'L2', bootVersion: '4.1' }).ok, true);
    const wrongBoard = store.verifyForBoot('r41', { boardId: 'L1', bootVersion: '2.7' });
    assert.equal(wrongBoard.ok, false);
    assert.match(wrongBoard.reason, /不允许板型/);
    const oldBoot = store.verifyForBoot('r41', { boardId: 'L2', bootVersion: '3.9' });
    assert.equal(oldBoot.ok, false);
    assert.match(oldBoot.reason, /低于下限/);
  } finally {
    cleanup();
  }
});

test('签名对登记内容的篡改敏感', () => {
  const { store, cleanup } = makeStore();
  try {
    store.register('r41');
    store.sign('r41');
    assert.equal(store.verifyForBoot('r41', { boardId: 'L2', bootVersion: '4.1' }).ok, true);
    // 篡改登记册中的块摘要后签名应失效。
    store.registry.packages.r41.parts.p0.sha256 = 'deadbeef';
    assert.equal(store.verifyForBoot('r41', { boardId: 'L2', bootVersion: '4.1' }).ok, false);
  } finally {
    cleanup();
  }
});
