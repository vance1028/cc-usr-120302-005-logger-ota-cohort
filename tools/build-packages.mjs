// 合成固件块生成器：固件是无执行能力的 UTF-8 文本，仅用于演练版本、摘要与槽能力。
// 用法：node tools/build-packages.mjs
// 重新生成 fixtures/packages 下全部包块，并重写 package-manifest.json。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const profiles = JSON.parse(readFileSync(new URL('fixtures/profiles.json', root), 'utf8'));
const packagesRoot = new URL('fixtures/packages/', root);

// 清空旧目录，保证生成结果只来自本文件的确定性规则。
rmSync(packagesRoot, { recursive: true, force: true });
mkdirSync(packagesRoot, { recursive: true });

const manifest = {};
for (const [pkgId, spec] of Object.entries(profiles.packages)) {
  manifest[pkgId] = {};
  for (const partId of spec.parts) {
    // 固定文案：同一包同一块每次重建字节完全一致，摘要因此稳定。
    const body = `合成固件块 ${pkgId}/${partId}\n`;
    const data = Buffer.from(body, 'utf8');
    const dir = new URL(`${pkgId}/`, packagesRoot);
    mkdirSync(dir, { recursive: true });
    const fileUrl = new URL(`${partId}.txt`, dir);
    writeFileSync(fileUrl, data);
    const rel = fileURLToPath(fileUrl).slice(fileURLToPath(root).length);
    manifest[pkgId][partId] = {
      file: rel.split('\\').join('/'),
      bytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
    };
  }
}

writeFileSync(new URL('fixtures/package-manifest.json', root), `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`已重建 ${Object.keys(manifest).length} 个合成包：${Object.keys(manifest).join('、')}\n`);
