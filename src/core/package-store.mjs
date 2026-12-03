import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseJson, sha256 } from '../lib/util.mjs';
import { versionAtLeast } from '../lib/version.mjs';

// 固件登记库：登记（manifest 与逐块摘要）与签发（Ed25519 签名）是两个独立动作，
// 设备写入按块摘要核对，启动按签名核对，自检再由设备独立回报。
export class PackageStore {
  constructor({ root, profilesPath, manifestPath, keyPath, registryPath }) {
    this.root = root;
    this.profilesPath = profilesPath;
    this.manifestPath = manifestPath;
    this.keyPath = keyPath;
    this.profiles = parseJson('profiles.json', readFileSync(profilesPath, 'utf8'));
    this.manifest = parseJson('package-manifest.json', readFileSync(manifestPath, 'utf8'));
    // 登记册默认跟随状态目录，避免并行演练共用同一登记文件。
    this.registryPath = registryPath ?? resolve(dirname(keyPath), '../firmware-registry.json');
    this.registry = existsSync(this.registryPath)
      ? parseJson('firmware-registry.json', readFileSync(this.registryPath, 'utf8'))
      : { packages: {} };
  }

  listBoards() {
    return this.profiles.boards;
  }

  getBoard(boardId) {
    const board = this.profiles.boards[boardId];
    if (!board) {
      throw new Error(`台账没有板型 ${boardId}`);
    }
    return board;
  }

  getPackageSpec(packageId) {
    const spec = this.profiles.packages[packageId];
    if (!spec) {
      throw new Error(`台账没有升级包 ${packageId}`);
    }
    return spec;
  }

  // 登记：逐块核对文件长度与 SHA-256，再写入本地登记册。登记不等于签发。
  register(packageId) {
    const spec = this.getPackageSpec(packageId);
    const parts = this.manifest[packageId];
    if (!parts) {
      throw new Error(`清单中没有包 ${packageId} 的块摘要`);
    }
    const registeredParts = {};
    for (const partId of spec.parts) {
      const entry = parts[partId];
      if (!entry) {
        throw new Error(`包 ${packageId} 缺少块 ${partId} 的清单条目`);
      }
      const file = resolve(this.root, entry.file);
      const data = readFileSync(file);
      if (data.length !== entry.bytes) {
        throw new Error(`块 ${packageId}/${partId} 长度不符：${data.length} != ${entry.bytes}`);
      }
      const digest = sha256(data);
      if (digest !== entry.sha256) {
        throw new Error(`块 ${packageId}/${partId} 摘要不符`);
      }
      registeredParts[partId] = { ...entry, sha256: digest };
    }
    const existing = this.registry.packages[packageId];
    this.registry.packages[packageId] = {
      packageId,
      boards: spec.boards,
      minimumBoot: spec.minimumBoot,
      wire: spec.wire,
      parts: registeredParts,
      registeredAt: existing?.registeredAt ?? null,
      // 重新登记意味着摘要可能变化，旧签名不再可信，必须重新签发。
      signature: null,
      signedAt: null,
    };
    this.#save();
    return this.registry.packages[packageId];
  }

  ensureKeys() {
    if (existsSync(this.keyPath)) {
      return parseJson('signing-key', readFileSync(this.keyPath, 'utf8'));
    }
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pair = {
      alg: 'Ed25519',
      publicKey: publicKey.export({ format: 'pem', type: 'spki' }),
      privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    };
    mkdirSync(dirname(this.keyPath), { recursive: true });
    writeFileSync(this.keyPath, JSON.stringify(pair, null, 2), { mode: 0o600 });
    return pair;
  }

  #signingPayload(packageId) {
    // 签名覆盖包身份、板型、引导下限与每块摘要；块文件本身已由摘要锁定。
    const record = this.registry.packages[packageId];
    if (!record) {
      throw new Error(`包 ${packageId} 尚未登记，不能签发`);
    }
    return Buffer.from(JSON.stringify({
      packageId,
      boards: record.boards,
      minimumBoot: record.minimumBoot,
      wire: record.wire,
      parts: Object.fromEntries(Object.entries(record.parts)
        .map(([partId, entry]) => [partId, { bytes: entry.bytes, sha256: entry.sha256 }])),
    }), 'utf8');
  }

  // 签发：对登记摘要做 Ed25519 签名。未签发的包设备拒绝试启动。
  sign(packageId) {
    const pair = this.ensureKeys();
    const record = this.registry.packages[packageId];
    if (!record) {
      throw new Error(`包 ${packageId} 尚未登记，不能签发`);
    }
    const signature = sign(null, this.#signingPayload(packageId), pair.privateKey);
    record.signature = signature.toString('base64');
    record.signedAt = Date.now();
    this.#save();
    return record;
  }

  // 启动侧核对：先验板型与引导版本，再验签发签名。
  verifyForBoot(packageId, { boardId, bootVersion }) {
    const record = this.registry.packages[packageId];
    if (!record) {
      return { ok: false, reason: `包 ${packageId} 未登记` };
    }
    if (!record.boards.includes(boardId)) {
      return { ok: false, reason: `包 ${packageId} 不允许板型 ${boardId}` };
    }
    if (!versionAtLeast(bootVersion, record.minimumBoot)) {
      return { ok: false, reason: `引导版本 ${bootVersion} 低于下限 ${record.minimumBoot}` };
    }
    if (!record.signature) {
      return { ok: false, reason: `包 ${packageId} 未签发` };
    }
    const pair = existsSync(this.keyPath)
      ? parseJson('signing-key', readFileSync(this.keyPath, 'utf8'))
      : null;
    if (!pair) {
      return { ok: false, reason: '本地没有验签公钥材料' };
    }
    const ok = verify(null, this.#signingPayload(packageId), pair.publicKey, Buffer.from(record.signature, 'base64'));
    return ok ? { ok: true, record } : { ok: false, reason: `包 ${packageId} 签名无效` };
  }

  // 写入侧核对：逐块比对 SHA-256，与签名核对相互独立。
  verifyPart(packageId, partId, data) {
    const record = this.registry.packages[packageId];
    const entry = record?.parts[partId] ?? this.manifest[packageId]?.[partId];
    if (!entry) {
      return { ok: false, reason: `没有块 ${packageId}/${partId} 的摘要` };
    }
    if (data.length !== entry.bytes) {
      return { ok: false, reason: `块 ${packageId}/${partId} 长度不符` };
    }
    const digest = sha256(data);
    return digest === entry.sha256
      ? { ok: true, sha256: digest, bytes: entry.bytes }
      : { ok: false, reason: `块 ${packageId}/${partId} 摘要不符` };
  }

  readPart(packageId, partId) {
    const entry = this.manifest[packageId]?.[partId];
    if (!entry) {
      throw new Error(`清单没有块 ${packageId}/${partId}`);
    }
    return readFileSync(resolve(this.root, entry.file));
  }

  partSize(packageId, partId) {
    const entry = this.manifest[packageId]?.[partId];
    if (!entry) {
      throw new Error(`清单没有块 ${packageId}/${partId}`);
    }
    return entry.bytes;
  }

  listRegistry() {
    return Object.values(this.registry.packages).map(record => ({
      packageId: record.packageId,
      boards: record.boards,
      minimumBoot: record.minimumBoot,
      wire: record.wire,
      parts: Object.keys(record.parts),
      signed: Boolean(record.signature),
    }));
  }

  #save() {
    mkdirSync(dirname(this.registryPath), { recursive: true });
    writeFileSync(this.registryPath, `${JSON.stringify(this.registry, null, 2)}\n`);
  }
}
