// 版本号在引导版本内按数字段比较，例如 4.10 > 4.9、2.7.1 > 2.7。
export function compareVersion(a, b) {
  const pa = String(a).split('.').map(segment => Number.parseInt(segment, 10));
  const pb = String(b).split('.').map(segment => Number.parseInt(segment, 10));
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) {
    throw new Error(`版本号必须是数字段：${a} / ${b}`);
  }
  const length = Math.max(pa.length, pb.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) {
      return diff > 0 ? 1 : -1;
    }
  }
  return 0;
}

export function versionAtLeast(candidate, minimum) {
  return compareVersion(candidate, minimum) >= 0;
}
