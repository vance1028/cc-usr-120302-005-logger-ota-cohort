// 场景时钟：所有时刻都是场景基准之后的毫秒，可被 --now 固定以保证演练可重复。
export class Clock {
  constructor(fixedMs = null) {
    this.fixedMs = fixedMs;
    this.syntheticMs = fixedMs;
  }

  now() {
    if (this.fixedMs !== null) {
      return this.fixedMs;
    }
    if (this.syntheticMs !== null) {
      return this.syntheticMs;
    }
    return Date.now();
  }

  // 无固定时钟时，推进虚拟场景时间（不会往回走）。
  advance(ms) {
    const next = this.now() + ms;
    this.syntheticMs = next;
    return next;
  }
}
