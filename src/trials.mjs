// 试验聚合与状态机：申请、分段中止/恢复、批次确认、独立结果先发、租约保护。
//
// 状态机：
//   requested（中心可显示已申请）→ admitted（现场实际准入，含租约）
//   admitted 下各阶段可独立 suspend/resume；整体可 suspend。
//   已开始的试验持有带围栏（boot）的租约：失联期间别人抢不走其容量，
//   只有完成、整试验中止且不复测、或管理员强制收回（需带围栏核对）才释放。
//
// 结果提交纪律：
// - separable 中的阶段才允许脱离共享容量单独先发；
// - 已 received（deliveries 物证）的结果片独立可提交；
// - 非可分阶段的连续回馈计划，容量无法保证时只能等待实测或改用独立负载。

export class TrialError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TrialError';
    this.code = code;
  }
}

const PHASE_STATES = new Set(['planned', 'running', 'suspended', 'done']);

export class TrialManager {
  constructor({ ledger, now = 0 } = {}) {
    if (!ledger) throw new Error('TrialManager 需要容量账本');
    this.ledger = ledger;
    this.now = now;
    this.trials = new Map(); // id -> trial 运行态
    this.deliveries = [];    // 结果片物证
  }

  // 登记资料中的试验定义（plan 为 trials 来件）
  registerPlan(plan) {
    const phases = plan.phases.map(name => ({
      name,
      separable: plan.separable.includes(name),
      state: 'planned',
      results: [], // 已确认批次（meterId/amount）
    }));
    this.trials.set(plan.id, {
      id: plan.id,
      unit: plan.unit,
      group: plan.group,        // null 表示只用自身负载
      sink: plan.sink ?? null,
      phases,
      status: 'defined',        // defined -> requested -> admitted -> suspended/completed/aborted
      requestedAt: null,
      admittedAt: null,
      lease: null,
      retest: null,
      note: plan.budget != null ? `合成吸收点 budget=${plan.budget}` : null,
    });
    return this.trials.get(plan.id);
  }

  // 试验员用全新计划实办启动申请；被拒后可带新参数重新申请（如等到实测余量、改用独立负载）。
  request(trialId, { sink, demand = 0, boot = null, at = this.now } = {}) {
    const trial = this.#get(trialId);
    if (!['defined', 'requested'].includes(trial.status)) {
      throw new TrialError('NOT_NEW', `试验 ${trialId} 已准入/结束，不能重新实办`);
    }
    trial.status = 'requested';
    trial.requestedAt = at;
    trial.pending = { sink: sink ?? trial.sink, demand, boot };
    return { id: trialId, status: 'requested', pending: trial.pending,
      note: '中心可显示已申请；实际回馈以准入与批次确认为准' };
  }

  // 准入：由 AdmissionService 完成接线/移动窗口校验后调用
  admit(trialId, { at = this.now, fencing } = {}) {
    const trial = this.#get(trialId);
    if (trial.status !== 'requested') throw new TrialError('NOT_REQUESTED', `试验 ${trialId} 状态为 ${trial.status}`);
    const { sink, demand, boot } = trial.pending ?? {};

    // 只用自身负载的试验不碰共享容量。
    if (trial.group == null || demand === 0) {
      trial.status = 'admitted';
      trial.admittedAt = at;
      trial.lease = null;
      trial.pending = null;
      return { id: trialId, status: 'admitted', lease: null, localOnly: true };
    }
    if (!sink) throw new TrialError('NO_SINK', '共享回馈试验必须指定吸收装置');
    const leaseId = `lease:${trialId}:${at}`;
    const ok = this.ledger.hold(sink, demand, { id: leaseId, key: `trial:${trialId}`, at, trial: trialId, boot });
    if (!ok) {
      throw new TrialError('INSUFFICIENT_CAPACITY',
        `装置 ${sink} 可用容量不足，连续回馈计划须等待实测或改用独立负载`);
    }
    trial.status = 'admitted';
    trial.admittedAt = at;
    trial.lease = { id: leaseId, sink, amount: demand, boot, since: at, fenced: true };
    trial.sink = sink;
    trial.pending = null;
    return { id: trialId, status: 'admitted', lease: trial.lease };
  }

  setPhase(trialId, phaseName, state, at = this.now) {
    if (!PHASE_STATES.has(state)) throw new TrialError('BAD_PHASE', `未知阶段状态 ${state}`);
    const trial = this.#requireAdmitted(trialId);
    const phase = this.#getPhase(trial, phaseName);
    phase.state = state;
    if (phaseName === trial.phases.at(-1).name && state === 'done') this.#maybeComplete(trial);
    return { trial: trialId, phase: phaseName, state, at };
  }

  // 分段中止（可只挂一个阶段）；整体挂起不传 phaseName
  suspend(trialId, phaseName = null, at = this.now) {
    const trial = this.#requireAdmitted(trialId);
    if (phaseName) return this.setPhase(trialId, phaseName, 'suspended', at);
    trial.status = 'suspended';
    trial.suspendedAt = at;
    // 租约保留：失联/挂起期间别人不能抢用承诺停靠阶段的容量。
    return { id: trialId, status: 'suspended', leaseKept: trial.lease?.id ?? null };
  }

  resume(trialId, phaseName = null, at = this.now, { boot } = {}) {
    const trial = this.#get(trialId);
    if (trial.status === 'suspended') {
      this.#checkFence(trial, boot);
      trial.status = 'admitted';
    }
    if (phaseName) {
      const phase = this.#getPhase(trial, phaseName);
      if (phase.state !== 'suspended') throw new TrialError('NOT_SUSPENDED', `阶段 ${phaseName} 未处于中止态`);
      this.#checkFence(trial, boot);
      phase.state = 'running';
    }
    return { id: trialId, status: trial.status, resumedAt: at };
  }

  // 确认实际回馈批次：把一条仪表判定对应到试验阶段。
  // 允许结构可归属但需要试验上下文的旧端模值在此入账；拒绝无方向/越线/跨班读数。
  confirmBatch(trialId, phaseName, meterVerdict, { at = this.now } = {}) {
    const trial = this.#requireAdmitted(trialId);
    const phase = this.#getPhase(trial, phaseName);
    if (phase.state === 'done') throw new TrialError('PHASE_DONE', `阶段 ${phaseName} 已结束`);
    const acceptable = new Set(['verified-directional', 'sole-load-unsigned']);
    if (!acceptable.has(meterVerdict.verdict)) {
      throw new TrialError('UNVERIFIABLE_BATCH',
        `仪表 ${meterVerdict.id} 判定为 ${meterVerdict.verdict}，不能确认为回馈批次`);
    }
    if (meterVerdict.group !== trial.group && trial.group != null) {
      throw new TrialError('GROUP_MISMATCH', `仪表组 ${meterVerdict.group} 与试验组 ${trial.group} 不一致`);
    }
    if (phase.results.some(r => r.meterId === meterVerdict.id)) {
      throw new TrialError('DUP_BATCH', `批次 ${meterVerdict.id} 已确认过`);
    }
    const batch = { meterId: meterVerdict.id, amount: meterVerdict.amount, verdict: meterVerdict.verdict, at };
    phase.results.push(batch);
    phase.state = phase.state === 'planned' ? 'running' : phase.state;
    if (trial.sink) {
      this.ledger.addVerified(trial.sink, meterVerdict.amount,
        { id: `batch:${trialId}:${phaseName}:${meterVerdict.id}`, kind: 'batch', meterVerdict });
    }
    return { trial: trialId, phase: phaseName, ...batch };
  }

  // 结果片物证（deliveries 来件）
  registerDelivery(d) {
    this.deliveries.push(d);
    const trial = this.trials.get(d.trial);
    if (trial) {
      const phase = trial.phases.find(p => p.name === d.phase);
      if (phase && !phase.delivered) phase.delivered = d.kind;
    }
    return d;
  }

  // 进入中止阶段前提出独立场地复测；已开始的结果片保留。
  requestRetest(trialId, { at = this.now } = {}) {
    const trial = this.#requireAdmitted(trialId);
    trial.retest = { requestedAt: at, independentVenue: true,
      keptResults: trial.phases.flatMap(p => p.results.map(r => ({ phase: p.name, ...r }))) };
    return { id: trialId, ...trial.retest };
  }

  // 整试验中止：归还租约（承诺停靠阶段已完成的部分保留为已核实吸收）。
  abort(trialId, { at = this.now, boot } = {}) {
    const trial = this.#get(trialId);
    this.#checkFence(trial, boot);
    if (trial.lease) this.ledger.releaseLease(trial.lease.id);
    trial.status = 'aborted';
    trial.endedAt = at;
    trial.lease = null;
    return { id: trialId, status: 'aborted', at };
  }

  // 现场停止后视图：哪些原结果可独立提交、哪份仍占额度、下一位能否独立继续。
  stopView(trialId) {
    const trial = this.#get(trialId);
    const phases = trial.phases.map(phase => {
      const received = this.deliveries.some(
        d => d.trial === trial.id && d.phase === phase.name && d.kind === 'received');
      const confirmed = phase.results.reduce((sum, r) => sum + r.amount, 0);
      let independentlySubmittable;
      if (received) independentlySubmittable = true;            // 已交给实验人员的结果片
      else if (phase.separable && phase.results.length > 0) independentlySubmittable = true;
      else independentlySubmittable = false;
      return {
        name: phase.name,
        separable: phase.separable,
        state: phase.state,
        confirmedAmount: confirmed,
        received,
        independentlySubmittable,
        stillHoldsCapacity: !independentlySubmittable && phase.state !== 'done',
      };
    });

    const separableAll = trial.phases.every(p => p.separable);
    const localOnly = trial.group == null;
    return {
      trial: trial.id,
      status: trial.status,
      group: trial.group,
      lease: trial.lease,
      phases,
      capacityStillHeld: trial.lease
        ? this.ledger.totals(trial.lease.sink).held
        : 0,
      nextOperatorCanContinueIndependently: localOnly || separableAll,
      continuation: localOnly
        ? '独立负载试验，下一位可直接继续'
        : separableAll
          ? '各段均可独立确认，下一位可用独立负载分段继续'
          : '存在不可分割的连续回馈段，下一位不能独立继续；须等实测余量或申请独立场地复测',
      retest: trial.retest,
    };
  }

  #maybeComplete(trial) {
    if (trial.phases.every(p => p.state === 'done')) {
      if (trial.lease) this.ledger.releaseLease(trial.lease.id);
      trial.status = 'completed';
      trial.lease = null;
    }
  }

  #get(id) {
    const trial = this.trials.get(id);
    if (!trial) throw new TrialError('UNKNOWN_TRIAL', `未知试验 ${id}`);
    return trial;
  }

  #requireAdmitted(id) {
    const trial = this.#get(id);
    if (!['admitted', 'suspended'].includes(trial.status)) {
      throw new TrialError('NOT_ADMITTED', `试验 ${id} 尚未准入（当前 ${trial.status}）`);
    }
    return trial;
  }

  #getPhase(trial, name) {
    const phase = trial.phases.find(p => p.name === name);
    if (!phase) throw new TrialError('UNKNOWN_PHASE', `试验 ${trial.id} 无阶段 ${name}`);
    return phase;
  }

  // 围栏核对：恢复/中止时若租约带 boot，来人必须出示同一 boot，防止失联期间被冒用。
  #checkFence(trial, boot) {
    if (trial.lease?.boot != null && boot != null && boot !== trial.lease.boot) {
      throw new TrialError('FENCE_MISMATCH', `boot ${boot} 与租约围栏 ${trial.lease.boot} 不符`);
    }
  }
}
