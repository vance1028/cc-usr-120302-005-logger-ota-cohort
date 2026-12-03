import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { newId } from '../lib/util.mjs';

// 事件台账：所有变更只追加 journal.ndjson，state.json 只是回放快照。
// 控制端重启后重新回放全部事件即可定位设备已持有的片段与真实活动版本，
// 不依赖任何一次“安装结果回报”。
export class Journal {
  constructor(stateDir) {
    this.stateDir = resolve(stateDir);
    this.journalPath = resolve(this.stateDir, 'journal.ndjson');
    this.snapshotPath = resolve(this.stateDir, 'state.json');
    this.events = [];
    this.commandIndex = new Map();
    mkdirSync(this.stateDir, { recursive: true });
    this.#replay();
  }

  #replay() {
    this.events = [];
    this.commandIndex = new Map();
    if (!existsSync(this.journalPath)) {
      return;
    }
    const lines = readFileSync(this.journalPath, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const [index, line] of lines.entries()) {
      let event;
      try {
        event = JSON.parse(line);
      } catch (error) {
        throw new Error(`journal 第 ${index + 1} 行不是合法 JSON`, { cause: error });
      }
      if (!event.eventId || !event.type) {
        throw new Error(`journal 第 ${index + 1} 行缺少 eventId/type`);
      }
      this.events.push(event);
      if (event.commandId) {
        this.commandIndex.set(event.commandId, event);
      }
    }
  }

  // 命令幂等：同一 commandId 的重复提交回放为首事件，不产生第二条事件。
  dedupe(commandId) {
    return this.commandIndex.get(commandId) ?? null;
  }

  append(type, payload, { commandId = null, atMs = Date.now() } = {}) {
    const event = {
      eventId: newId('evt'),
      commandId,
      type,
      atMs,
      payload,
    };
    appendFileSync(this.journalPath, `${JSON.stringify(event)}\n`);
    this.events.push(event);
    if (commandId) {
      this.commandIndex.set(commandId, event);
    }
    return event;
  }

  snapshot(state) {
    const tmp = `${this.snapshotPath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ rebuiltAt: Date.now(), state }, null, 2)}\n`);
    renameSync(tmp, this.snapshotPath);
  }

  readSnapshot() {
    if (!existsSync(this.snapshotPath)) {
      return null;
    }
    return JSON.parse(readFileSync(this.snapshotPath, 'utf8'));
  }

  // 从头折叠事件；reducer(event, state) 原地或返回新状态。
  fold(initial, reducer) {
    let state = structuredClone(initial);
    for (const event of this.events) {
      const next = reducer(event, state);
      if (next !== undefined) {
        state = next;
      }
    }
    return state;
  }

  reset() {
    for (const file of [this.journalPath, this.snapshotPath]) {
      rmSync(file, { force: true });
    }
    this.#replay();
  }
}
