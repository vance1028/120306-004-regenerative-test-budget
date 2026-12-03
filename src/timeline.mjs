// 现场时间线：接线区间、共享装置移动、三类物证区分。
//
// 关键纪律：
// - /feed 的数组顺序不是业务时刻（资料中明确存在 at 倒序），一切按 at 排序。
// - connections 给出实物接线：end 为半开区间 [start, end)；没有 end 表示仍接着。
// - sinks 的 move-request 只是申请，connect 才是实际接好；两者之间禁止新回馈试验，
//   但只依赖自身负载的试验不受影响。
// - 物证分三类，互不替代：
//     meter-reset  仪表只复位（新 boot 出现，接线与容量均不变）
//     rewiring     接线重接（connect，改变装置归属组）
//     absorption   值班员已核对的实际吸收量（released，用于容量结算）

function atOf(record) {
  return Number.isFinite(record.at) ? record.at : Number.POSITIVE_INFINITY;
}

// 由 connections + sinks 归并出每个 sink 的接线区间。
// connect 来件与 connections 互相印证；任一来源都纳入，按 (group, start, end) 去重。
export function buildWiring(dataset) {
  const intervals = [];
  const seen = new Set();
  const add = (sink, group, start, end) => {
    const key = `${sink}|${group}|${start ?? ''}|${end ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    intervals.push({ sink, group, start: start ?? -Infinity, end: end ?? Infinity });
  };

  for (const c of dataset.connections ?? []) {
    add(c.sink, c.group, c.start ?? null, c.end ?? null);
  }
  for (const s of dataset.sinks ?? []) {
    if (s.kind === 'connect') add(s.sink, s.group, s.at, null);
  }
  intervals.sort((a, b) => a.start - b.start || a.group.localeCompare(b.group));
  return intervals;
}

// 归并共享装置的移动申请与实际接线，得到每台 sink 的状态窗口。
// 状态：connected（实际接在某组）、moving（已申请移动、尚未实际接好）。
// connections 与 sinks.connect 是同一事实的两个来源，按 (sink,type,at,group) 去重。
export function buildMoves(dataset) {
  const events = [];
  const seen = new Set();
  const push = (ev) => {
    const key = `${ev.sink}|${ev.type}|${ev.at}|${ev.group ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    events.push(ev);
  };
  for (const s of dataset.sinks ?? []) {
    if (s.kind === 'move-request') {
      push({ at: atOf(s), type: 'move-request', sink: s.sink, group: null, from: s.from, to: s.to, source: s });
    } else if (s.kind === 'connect') {
      push({ at: atOf(s), type: 'connect', sink: s.sink, group: s.group, source: s });
    }
  }
  for (const c of dataset.connections ?? []) {
    if (c.end != null) push({ at: c.end, type: 'disconnect', sink: c.sink, group: c.group, source: c });
    if (c.start != null) push({ at: c.start, type: 'connect', sink: c.sink, group: c.group, source: c });
  }
  events.sort((a, b) => a.at - b.at || a.type.localeCompare(b.type));

  const sinks = new Map();
  for (const ev of events) {
    const entry = sinks.get(ev.sink) ?? { sink: ev.sink, windows: [], pending: null, connectedGroup: null };
    if (ev.type === 'move-request') {
      entry.pending = { from: ev.from, to: ev.to, since: ev.at };
    } else if (ev.type === 'disconnect') {
      entry.windows.push({ state: 'moving', group: null, start: ev.at, end: null });
      entry.connectedGroup = null;
    } else if (ev.type === 'connect') {
      const last = entry.windows[entry.windows.length - 1];
      if (last && last.end == null) last.end = ev.at;
      entry.windows.push({ state: 'connected', group: ev.group, start: ev.at, end: null });
      entry.connectedGroup = ev.group;
      entry.pending = null;
    }
    sinks.set(ev.sink, entry);
  }
  return sinks;
}

// 三类物证清单，按时间排序，供准入与现场停止视图引用。
export function buildEvidence(dataset, wiring, moves) {
  const items = [];
  // unit 标签在不同组/不同企业间会重复，物理台身份按 unit+group 区分。
  const boots = new Map(); // unit|group -> 当前已知 boot
  for (const m of [...(dataset.meters ?? [])].sort((a, b) => atOf(a) - atOf(b))) {
    const deviceKey = `${m.unit}|${m.group}`;
    const prev = boots.get(deviceKey);
    if (prev != null && prev !== m.boot) {
      items.push({ type: 'meter-reset', at: atOf(m), unit: m.unit, group: m.group,
        fromBoot: prev, toBoot: m.boot, source: m });
    }
    boots.set(deviceKey, m.boot);
  }
  for (const w of wiring) {
    if (Number.isFinite(w.start)) {
      items.push({ type: 'rewiring', at: w.start, sink: w.sink, group: w.group, start: w.start, end: w.end, source: null });
    }
  }
  for (const s of dataset.sinks ?? []) {
    if (s.kind === 'released') {
      items.push({ type: 'absorption', at: atOf(s), unit: s.unit, group: s.group, source: s });
    }
  }
  return items.sort((a, b) => a.at - b.at || a.type.localeCompare(b.type));
}

export class Timeline {
  constructor(dataset) {
    this.dataset = dataset;
    this.wiring = buildWiring(dataset);
    this.moves = buildMoves(dataset);
    this.evidence = buildEvidence(dataset, this.wiring, this.moves);
  }

  // 某组在 at 时刻实际接着哪些 sink
  sinksConnectedTo(group, at) {
    return this.wiring.filter(w => w.group === group && w.start <= at && at < w.end);
  }

  // 某 sink 在 at 时刻实际接在哪组；没接好返回 null
  groupOf(sink, at) {
    const w = this.wiring.find(x => x.sink === sink && x.start <= at && at < x.end);
    return w ? w.group : null;
  }

  // 某 sink 在 at 时刻是否处于“已申请移动、未实际接好”的窗口
  isMoving(sink, at) {
    const entry = this.moves.get(sink);
    if (!entry) return false;
    return entry.windows.some(w => w.state === 'moving' && w.start <= at && at < (w.end ?? Infinity));
  }

  // 找到覆盖该时刻的接线区间（用于旧台“唯一方向负载”判定的分段边界）
  intervalFor(group, at) {
    return this.wiring.find(w => w.group === group && w.start <= at && at < w.end) ?? null;
  }
}
