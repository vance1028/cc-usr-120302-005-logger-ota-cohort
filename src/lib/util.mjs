import { createHash, randomUUID } from 'node:crypto';

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function sha256HexOfText(text) {
  return sha256(Buffer.from(text, 'utf8'));
}

export function newId(prefix) {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

// 确定性短标识：用于让同一条命令在重放时落到同一个幂等键。
export function stableId(prefix, parts) {
  const digest = sha256HexOfText(parts.join('|')).slice(0, 10);
  return `${prefix}-${digest}`;
}

export function parseJson(file, text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} 不是合法 JSON：${error.message}`, { cause: error });
  }
}

export function requireKey(record, key, where) {
  if (record[key] === undefined || record[key] === null) {
    throw new Error(`${where} 缺少字段 ${key}`);
  }
  return record[key];
}
