// 台架接入与试验准入服务：把各资料流归并成一个可查询的现场模型。
//
// 接入顺序纪律：先全量拉取（offset 仅作游标），再按各记录的 at 在服务内重排；
// 同一 id 的来件重复接入是幂等的，终端重连不会重复入账。

import { Timeline } from './timeline.mjs';
import { evaluateMeters, isVerifiedRegeneration } from './meters.mjs';
import { Ledger } from './ledger.mjs';
import { TrialManager } from './trials.mjs';

function atOf(record) {
  return Number.isFinite(record.at) ? record.at : Number.POSITIVE_INFINITY;
}

export class AdmissionService {
  constructor(dataset = {}, { now } = {}) {
    this.dataset = dataset;
    this.timeline = new Timeline(dataset);
    this.ledger = new Ledger(dataset.capacity ?? []);
    this.trials = new TrialManager({ ledger: this.ledger, now });
    this.meterVerdicts = new Map();
    this.ingestedIds = new Set();
    this.#ingest();
  }

  #ingest() {
    // 试验定义
    for (const plan of this.dataset.trials ?? []) {
      if (!this.ingestedIds.has(`plan:${plan.id}`)) {
        this.ingestedIds.add(`plan:${plan.id}`);
        this.trials.registerPlan(plan);
      }
    }

    // 保留来件（按时间）
    for (const s of [...(this.dataset.sinks ?? [])].sort((a, b) => atOf(a) - atOf(b))) {
      if (s.kind !== 'reserve') continue;
      const key = `reserve:${s.id}`;
      if (this.ingestedIds.has(key)) continue;
      this.ingestedIds.add(key);
      // reserve 归属现场保留：挂在该组接线期间的装置上；无 at 的来件按该组首个接线窗口归属。
      const sink = Number.isFinite(s.at)
        ? this.#sinkForGroup(s.group, s.at)
        : (this.timeline.wiring.find(w => w.group === s.group)?.sink ?? null);
      if (!sink) {
        this.ingestedIds.add(`${key}:dangling`);
        continue;
      }
      this.ledger.hold(sink, s.budget, { id: s.id, key: `reserve:${s.unit}:${s.group}`, at: s.at, source: s });
    }

    // 仪表判定 + 方向回馈直接入账
    for (const verdict of evaluateMeters(this.dataset.meters ?? [], this.timeline)) {
      this.meterVerdicts.set(verdict.id, verdict);
      if (isVerifiedRegeneration(verdict)) {
        const sink = this.timeline.sinksConnectedTo(verdict.group, verdict.at)[0]?.sink;
        if (sink) {
          this.ledger.addVerified(sink, verdict.amount,
            { id: `meter:${verdict.id}`, kind: 'directional-meter', verdict });
        }
      }
    }

    // 值班员核对的实际吸收量：结算对应保留
    for (const s of [...(this.dataset.sinks ?? [])].sort((a, b) => atOf(a) - atOf(b))) {
      if (s.kind !== 'released') continue;
      const key = `release:${s.id}`;
      if (this.ingestedIds.has(key)) continue;
      this.ingestedIds.add(key);
      this.ledger.release(`reserve:${s.unit}:${s.group}`, { id: s.id, ...s });
    }

    // 结果片物证
    for (const d of this.dataset.deliveries ?? []) this.trials.registerDelivery(d);
  }

  #sinkForGroup(group, at) {
    return this.timeline.sinksConnectedTo(group, at)[0]?.sink ?? null;
  }

  // 试验员视角：用资料中的试验计划发起申请。demand 为承诺停靠阶段需要的吸收额。
  requestTrial(trialId, options = {}) {
    const plan = (this.dataset.trials ?? []).find(p => p.id === trialId);
    if (!plan) throw new Error(`资料中无试验计划 ${trialId}`);
    const sink = options.sink ?? this.#sinkForGroup(plan.group, options.at ?? this.trials.now) ?? null;
    return this.trials.request(trialId, { ...options, sink });
  }

  // 准入决策：把接线窗口、移动冻结、容量保证一次性判清楚。
  decide(trialId, options = {}) {
    const plan = (this.dataset.trials ?? []).find(p => p.id === trialId);
    const request = this.requestTrial(trialId, options);
    const at = options.at ?? this.trials.now;
    const { sink, demand } = request.pending;

    // 只用自身负载的设备随时可准入。
    if (plan.group == null || demand === 0) {
      return { admitted: true, localOnly: true, admission: this.trials.admit(trialId, { at, fencing: true }) };
    }

    const connectedGroup = this.timeline.groupOf(sink, at);
    if (connectedGroup == null) {
      return { admitted: false, reason: 'SINK_NOT_CONNECTED',
        detail: `装置 ${sink} 在时刻 ${at} 未实际接好，新回馈试验须等实际接线` };
    }
    if (connectedGroup !== plan.group) {
      return { admitted: false, reason: 'WRONG_GROUP',
        detail: `装置 ${sink} 现接在 ${connectedGroup}，试验属于 ${plan.group}` };
    }
    if (this.timeline.isMoving(sink, at)) {
      return { admitted: false, reason: 'MOVE_IN_PROGRESS',
        detail: '共享装置移动申请已登记但未实际接好，期间禁止新回馈试验（独立负载不受影响）' };
    }
    const totals = this.ledger.totals(sink);
    if (totals.available < demand) {
      const continuous = plan.separable.length === 0;
      return { admitted: false,
        reason: continuous ? 'CONTINUOUS_NO_GUARANTEE' : 'INSUFFICIENT_CAPACITY',
        detail: continuous
          ? '连续回馈且容量无法保证：等待实测余量，或改用可独立验证的负载'
          : `需要 ${demand}，仅剩 ${totals.available}`, totals };
    }
    return { admitted: true, admission: this.trials.admit(trialId, { at, fencing: true }), totals };
  }

  // 把一条已判定仪表对应到试验阶段（确认实际回馈批次）
  confirmBatch(trialId, phaseName, meterId, options) {
    const verdict = this.meterVerdicts.get(meterId);
    if (!verdict) throw new Error(`未知仪表来件 ${meterId}`);
    return this.trials.confirmBatch(trialId, phaseName, verdict, options);
  }

  // 现场停止视图
  stopView(trialId) {
    return this.trials.stopView(trialId);
  }

  // 管理视图：容量、仪表判定、物证、移动窗口、试验状态汇总
  report() {
    return {
      ledger: this.ledger.snapshot(),
      meters: [...this.meterVerdicts.values()].map(v => ({
        id: v.id, unit: v.unit, group: v.group, at: v.at,
        verdict: v.verdict, amount: v.amount, reasons: v.reasons,
      })),
      evidence: this.timeline.evidence,
      moves: [...this.timeline.moves.values()].map(m => ({
        sink: m.sink, pending: m.pending,
        windows: m.windows.map(w => ({ ...w, end: Number.isFinite(w.end) ? w.end : null })),
      })),
      trials: [...this.trials.trials.values()].map(t => ({
        id: t.id, unit: t.unit, group: t.group, status: t.status,
        lease: t.lease, phases: t.phases.map(p => ({ name: p.name, state: p.state, separable: p.separable })),
      })),
      deliveries: this.trials.deliveries,
    };
  }
}
