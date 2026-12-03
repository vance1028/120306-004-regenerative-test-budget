// 共享吸收装置容量账本。
//
// 口径：
//   容量总额        capacity 来件（实测/给定的吸收点 budget）
//   已核实吸收 used  新端方向回馈，以及经试验批次确认的旧端唯一负载模值
//   保留份额   held  reserve 来件，以及准入时为试验承诺的停靠阶段建立的租约
//   可用       = 总额 - 已核实吸收 - 保留份额
//
// 纪律：
// - 未知方向的总量（旧端共享支路模值）永远不进账，保留份额不会被它重复支配。
// - 同一来源（仪表/释放来件）只入账一次；同一保留只结算一次。
// - 释放（值班员核对的实际吸收量）把对应保留转为已核实吸收：
//   有 amount 按核对值，没有 amount 视为该保留全部未实际占用，份额整体归还。

export class Ledger {
  constructor(capacityRecords = []) {
    this.budget = new Map();          // sink -> 总额
    this.used = new Map();            // sink -> 已核实吸收
    this.pending = new Map();         // sink -> 保留记录列表
    this.settledReserves = new Set(); // 已结算保留 id
    this.usageSources = new Set();    // 已入账来源 id（防重复）
    this.usageDetail = [];            // 入账明细，便于现场视图追溯
    for (const c of capacityRecords) this.budget.set(c.sink, c.budget);
  }

  totals(sink) {
    const budget = this.budget.get(sink) ?? 0;
    const used = this.used.get(sink) ?? 0;
    const held = (this.pending.get(sink) ?? []).reduce((sum, r) => sum + r.amount, 0);
    return { sink, budget, used, held, available: budget - used - held };
  }

  canReserve(sink, amount) {
    return this.totals(sink).available >= amount;
  }

  // 保留份额：reserve 来件或试验租约统一走这里。
  hold(sink, amount, holder) {
    if (!Number.isFinite(amount) || amount < 0) throw new Error('保留额必须为非负数');
    if (amount > 0 && !this.canReserve(sink, amount)) return false;
    const list = this.pending.get(sink) ?? [];
    list.push({ id: holder.id, amount, holder, since: holder.at ?? null });
    this.pending.set(sink, list);
    return true;
  }

  // 值班员核对释放：按核对量把保留转为已核实吸收，其余归还。
  release(holderKey, source) {
    for (const [sink, list] of this.pending) {
      const idx = list.findIndex(r => r.holder.key === holderKey);
      if (idx === -1) continue;
      const [reserve] = list.splice(idx, 1);
      if (this.settledReserves.has(reserve.id)) continue;
      this.settledReserves.add(reserve.id);
      const verified = Number.isFinite(source.amount)
        ? Math.max(0, Math.min(source.amount, reserve.amount))
        : 0;
      if (verified > 0) this.#addUsed(sink, verified, { id: source.id ?? reserve.id, kind: 'absorption', source });
      return { sink, reserveId: reserve.id, amount: reserve.amount, verified, returned: reserve.amount - verified };
    }
    return null;
  }

  // 试验中止/完成后由试验状态机归还未核实的租约。
  releaseLease(leaseId) {
    for (const [sink, list] of this.pending) {
      const idx = list.findIndex(r => r.id === leaseId);
      if (idx === -1) continue;
      const [reserve] = list.splice(idx, 1);
      return { sink, leaseId, returned: reserve.amount };
    }
    return null;
  }

  // 已核实吸收入账（方向计量或批次确认的模值）。sourceId 去重。
  addVerified(sink, amount, source) {
    if (amount <= 0) return false;
    const sourceId = source.id;
    if (this.usageSources.has(sourceId)) return false;
    this.usageSources.add(sourceId);
    this.#addUsed(sink, amount, source);
    return true;
  }

  #addUsed(sink, amount, source) {
    this.used.set(sink, (this.used.get(sink) ?? 0) + amount);
    this.usageDetail.push({ sink, amount, sourceId: source.id, kind: source.kind });
  }

  snapshot() {
    return [...this.budget.keys()].map(sink => this.totals(sink));
  }
}
