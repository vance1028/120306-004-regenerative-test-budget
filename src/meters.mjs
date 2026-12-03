// 仪表来件判定。
//
// 现场纪律（README + 题面）：
// - 旧端 total 只有模值，方向可信度受实际接线与支路唯一性限制。
//   只有该台在所属接线区间内是唯一方向负载时，组测量才可以对应到它；
//   且对应到具体试验还要由试验批次确认（见 trials.mjs）。
// - 新端 powerSigned 带符号：负值=向吸收装置回馈，正值=取用，零=无交换。
// - 新台本地缓存可能在切换吸收装置后补齐：以 boot 作为围栏，
//   同一 boot 先在另一组出现过，之后换组补报的读数一律拒绝，不能把上一班余量算给新组。
// - 接线窗口外的采样不进入任何一组的容量账。

function atOf(record) {
  return Number.isFinite(record.at) ? record.at : Number.POSITIVE_INFINITY;
}

// 评估一组仪表来件。timeline 提供接线区间。
// 返回与输入等长、同序的判定结果。
export function evaluateMeters(meters, timeline) {
  const ordered = [...meters].sort((a, b) => atOf(a) - atOf(b));

  // 每个接线区间内出现过哪些台（按 unit 去重），用于支路唯一性。
  const unitsOnInterval = new Map(); // interval 对象 -> Set(unit)
  const intervalOf = (m) => timeline.intervalFor(m.group, atOf(m));
  for (const m of ordered) {
    const interval = intervalOf(m);
    if (!interval) continue;
    if (!unitsOnInterval.has(interval)) unitsOnInterval.set(interval, new Set());
    unitsOnInterval.get(interval).add(m.unit);
  }

  // boot 围栏：boot 首次在有效（接线内）采样中出现时绑定其物理台与组。
  // unit 标签跨组重复，因此归属同时记录 unit 与 group；
  // 同一 boot 换组补报（新台切换吸收装置后本地缓存补齐）在此被拦下。
  const bootOwner = new Map(); // boot -> { unit, group }
  const results = new Map();  // meter id -> verdict 对象

  for (const m of ordered) {
    const at = atOf(m);
    const interval = intervalOf(m);
    const base = { id: m.id, meter: m, at, group: m.group, unit: m.unit, amount: 0, reasons: [] };

    if (!interval) {
      results.set(m.id, { ...base, verdict: 'reject:no-wiring',
        reasons: [`时刻 ${at} 组 ${m.group} 未接任何吸收装置，采样不入账`] });
      continue;
    }

    // 围栏只在“接线内”的采样上建立与校验；换组补报的旧 boot 在此被拦下。
    const owner = bootOwner.get(m.boot);
    if (owner && (owner.group !== m.group || owner.unit !== m.unit)) {
      results.set(m.id, { ...base, verdict: 'reject:stale-epoch',
        reasons: [`boot ${m.boot} 已绑定 ${owner.unit}/${owner.group}，疑似切换装置后补齐的本地缓存`] });
      continue;
    }
    if (!owner) bootOwner.set(m.boot, { unit: m.unit, group: m.group });

    if (m.unit === 'new') {
      if (!Number.isFinite(m.powerSigned)) {
        results.set(m.id, { ...base, verdict: 'reject:no-direction',
          reasons: ['新端未上报方向计量 powerSigned'] });
        continue;
      }
      if (m.powerSigned < 0) {
        results.set(m.id, { ...base, verdict: 'verified-directional', amount: -m.powerSigned,
          reasons: [`方向计量 ${m.powerSigned}，向吸收端回馈 ${-m.powerSigned}`] });
      } else if (m.powerSigned > 0) {
        results.set(m.id, { ...base, verdict: 'signed-uptake', amount: 0,
          reasons: [`方向计量 ${m.powerSigned} 为取用而非回馈，不占吸收额`] });
      } else {
        results.set(m.id, { ...base, verdict: 'signed-zero', amount: 0, reasons: ['零功率交换'] });
      }
      continue;
    }

    // 旧端：无符号模值，要求支路唯一。
    const others = [...unitsOnInterval.get(interval)].filter(u => u !== m.unit);
    if (others.length > 0) {
      results.set(m.id, { ...base, verdict: 'reject:unsigned-shared',
        reasons: [`接线区间 [${interval.start}, ${interval.end}) 内还有 ${others.join('、')}，无法独立验证方向，组测量不可对应本台`] });
      continue;
    }
    results.set(m.id, { ...base, verdict: 'sole-load-unsigned', amount: m.total ?? 0,
      reasons: ['区间内本台为唯一方向负载，模值可在试验批次确认后入账'] });
  }

  // 按输入顺序返回，避免调用方依赖时间排序副作用。
  return meters.map(m => results.get(m.id));
}

// 可直接计入“已核实吸收”的判定（新端方向回馈）。
export function isVerifiedRegeneration(verdict) {
  return verdict.verdict === 'verified-directional' && verdict.amount > 0;
}

// 结构上可归属、但还需试验批次确认的旧端模值。
export function isAttributableUnsigned(verdict) {
  return verdict.verdict === 'sole-load-unsigned' && verdict.amount > 0;
}
