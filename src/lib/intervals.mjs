// 左闭右开区间 [start, end) 的合并、裁剪与覆盖统计。
export function mergeIntervals(intervals) {
  const sorted = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (last && interval[0] <= last[1]) {
      last[1] = Math.max(last[1], interval[1]);
    } else {
      merged.push([...interval]);
    }
  }
  return merged;
}

// 取区间与 [from, to) 的交集。
export function clipIntervals(intervals, from, to) {
  return mergeIntervals(intervals)
    .filter(([start]) => start < to)
    .map(([start, end]) => [Math.max(start, from), Math.min(end, to)])
    .filter(([start, end]) => end > start);
}

export function coveredLength(intervals) {
  return mergeIntervals(intervals).reduce((sum, [start, end]) => sum + (end - start), 0);
}

export function gapIntervals(intervals, from, to) {
  const covered = clipIntervals(intervals, from, to);
  const gaps = [];
  let cursor = from;
  for (const [start, end] of covered) {
    if (start > cursor) {
      gaps.push([cursor, start]);
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < to) {
    gaps.push([cursor, to]);
  }
  return gaps;
}

export function overlaps([aStart, aEnd], [bStart, bEnd]) {
  return aStart < bEnd && bStart < aEnd;
}
