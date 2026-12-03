// 线路编码（wire）：旧板型以 v1 编码发送遥测，新板型用 v2。
// 两种编码都必须能被同一个采集消费者识别，旧编码不会因升级被丢弃。
//
// v1 帧：扁平字段 { line, wire:'v1', period:[start,end], tick }
// v2 帧：嵌套结构 { wire:'v2', route, range:{from,to}, tick, fwVersion, bootId }
// 解析后统一归一化为内部形态：
//   { line, wire, period:[start,end], tick, fwVersion, bootId }
export function normalizeTelemetry(framePayload) {
  if (!framePayload || typeof framePayload !== 'object') {
    throw new Error('遥测载荷必须是对象');
  }
  const wire = framePayload.wire;
  if (wire === 'v1') {
    const [start, end] = framePayload.period ?? [];
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      throw new Error('v1 遥测的 period 必须是左闭右开区间');
    }
    return {
      line: framePayload.line,
      wire: 'v1',
      period: [start, end],
      tick: framePayload.tick ?? null,
      fwVersion: framePayload.fwVersion ?? null,
      bootId: framePayload.bootId ?? null,
    };
  }
  if (wire === 'v2') {
    const range = framePayload.range;
    if (!range || !Number.isFinite(range.from) || !Number.isFinite(range.to) || range.to <= range.from) {
      throw new Error('v2 遥测的 range 必须是左闭右开区间');
    }
    return {
      line: framePayload.route ?? framePayload.line,
      wire: 'v2',
      period: [range.from, range.to],
      tick: framePayload.tick ?? null,
      fwVersion: framePayload.fwVersion ?? null,
      bootId: framePayload.bootId ?? null,
    };
  }
  throw new Error(`无法识别的线路编码：${String(wire)}`);
}

// 设备侧按其固件包声明的 wire 生成编码帧（测试与演练用）。
export function encodeTelemetry({ wire, line, period, tick = null, fwVersion = null, bootId = null }) {
  if (wire === 'v1') {
    return { line, wire: 'v1', period: [...period], tick, fwVersion, bootId };
  }
  if (wire === 'v2') {
    return {
      wire: 'v2',
      route: line,
      range: { from: period[0], to: period[1] },
      tick,
      fwVersion,
      bootId,
    };
  }
  throw new Error(`未知线路编码：${wire}`);
}
