import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { AdmissionService } from '../src/service.mjs';
import { Timeline } from '../src/timeline.mjs';
import { evaluateMeters } from '../src/meters.mjs';
import { Ledger } from '../src/ledger.mjs';
import { TrialManager, TrialError } from '../src/trials.mjs';

const file = fileURLToPath(new URL('../inputs.json', import.meta.url));
const dataset = JSON.parse(await readFile(file, 'utf8'));

// 资料自带的四条仪表读数预期判定
test('仪表判定：方向计量、唯一负载模值、共享支路、接线窗口外', () => {
  const service = new AdmissionService(dataset);
  const byId = Object.fromEntries(service.report().meters.map(m => [m.id, m]));
  assert.equal(byId.m1.verdict, 'reject:unsigned-shared'); // g1 区间内还有 new 台
  assert.equal(byId.m2.verdict, 'verified-directional');   // 新端 -8
  assert.equal(byId.m2.amount, 8);
  assert.equal(byId.m3.verdict, 'sole-load-unsigned');     // g2 区间唯一方向负载
  assert.equal(byId.m3.amount, 2);
  assert.equal(byId.m4.verdict, 'reject:no-wiring');       // t13 处于半开区间端点，s1 已离组
});

test('时间线按 at 而非数组顺序处理；半开区间端点不算接线', () => {
  const timeline = new Timeline(dataset);
  assert.equal(timeline.groupOf('s1', 12), 'g1');
  assert.equal(timeline.groupOf('s1', 13), null); // g1 end=13 为半开
  assert.equal(timeline.groupOf('s1', 15), null); // 移动申请后、实际接好前
  assert.equal(timeline.groupOf('s1', 17), 'g2');
  assert.equal(timeline.isMoving('s1', 15), true);
  assert.equal(timeline.isMoving('s1', 17), false);
});

test('未知方向的总量不支配保留份额：m1 模值 6 不进容量账', () => {
  const service = new AdmissionService(dataset);
  const s1 = service.ledger.totals('s1');
  // budget 22；m2 方向回馈 8 已核实；res1 保留 12 在 t20 经 released 结算（无 amount 全归还）
  assert.equal(s1.used, 8);
  assert.equal(s1.held, 0);
  assert.equal(s1.available, 14);
  assert.deepEqual(service.report().ledger, [
    { sink: 's1', budget: 22, used: 8, held: 0, available: 14 },
  ]);
});

test('新台切换吸收装置后补齐的缓存：boot 围栏拒绝跨组旧 boot', () => {
  const synthetic = {
    connections: [
      { group: 'g1', sink: 's1', end: 10 },
      { group: 'g2', sink: 's1', start: 12 },
    ],
    meters: [
      { id: 'x1', unit: 'new', boot: 'uA', at: 8, group: 'g1', powerSigned: -5 },
      { id: 'x2', unit: 'new', boot: 'uA', at: 14, group: 'g2', powerSigned: -4 }, // 同 boot 换组补报
      { id: 'x3', unit: 'new', boot: 'uB', at: 15, group: 'g2', powerSigned: -3 },
    ],
  };
  const timeline = new Timeline(synthetic);
  const verdicts = Object.fromEntries(
    evaluateMeters(synthetic.meters, timeline).map(v => [v.id, v]));
  assert.equal(verdicts.x1.verdict, 'verified-directional');
  assert.equal(verdicts.x2.verdict, 'reject:stale-epoch');
  assert.equal(verdicts.x3.verdict, 'verified-directional');
});

test('物证三类区分：仪表复位 ≠ 接线重接 ≠ 值班员核对的实际吸收量', () => {
  const service = new AdmissionService(dataset);
  const types = service.report().evidence.map(e => e.type);
  assert.ok(types.includes('rewiring'));
  assert.ok(types.includes('absorption'));
  // 资料里同一物理台没有换 boot（old/g1 始终 u1），不应误报复位
  const reset = service.report().evidence.filter(e => e.type === 'meter-reset');
  assert.equal(reset.length, 0);

  const withReset = new AdmissionService({
    meters: [
      { id: 'k1', unit: 'new', boot: 'uA', at: 1, group: 'g1', powerSigned: -1 },
      { id: 'k2', unit: 'new', boot: 'uB', at: 2, group: 'g1', powerSigned: -1 },
    ],
  });
  const r = withReset.report().evidence.find(e => e.type === 'meter-reset');
  assert.ok(r && r.fromBoot === 'uA' && r.toBoot === 'uB');
});

test('移动窗口：独立负载先办，共享新回馈须等实际接好', () => {
  const service = new AdmissionService(dataset);
  const blocked = service.decide('b', { sink: 's1', demand: 3, at: 15 });
  assert.equal(blocked.admitted, false);
  assert.equal(blocked.reason, 'SINK_NOT_CONNECTED');
  const local = service.decide('c', { demand: 0, at: 15 });
  assert.equal(local.admitted, true);
  assert.equal(local.localOnly, true);
  const after = service.decide('b', { sink: 's1', demand: 3, at: 18, boot: 'u6' });
  assert.equal(after.admitted, true);
  assert.ok(after.admission.lease.fenced);
});

test('连续回馈且容量无法保证：非可分计划拒绝并给出两条出路', () => {
  const service = new AdmissionService(dataset);
  const decision = service.decide('b', { sink: 's1', demand: 99, at: 18 });
  assert.equal(decision.admitted, false);
  assert.equal(decision.reason, 'CONTINUOUS_NO_GUARANTEE');
  // 换可保证容量后可重新实办
  const retry = service.decide('b', { sink: 's1', demand: 4, at: 18, boot: 'u6' });
  assert.equal(retry.admitted, true);
});

test('分段中止与恢复：租约保留，围栏不符拒绝恢复', () => {
  const service = new AdmissionService(dataset);
  service.decide('b', { sink: 's1', demand: 4, at: 18, boot: 'u6' });
  service.trials.suspend('b', 'regenerate', 19);
  const heldDuringSuspension = service.ledger.totals('s1').held;
  assert.equal(heldDuringSuspension, 4); // 失联/挂起别人抢不走
  assert.throws(() => service.trials.resume('b', 'regenerate', 19, { boot: 'uX' }),
    error => error.code === 'FENCE_MISMATCH');
  assert.doesNotThrow(() => service.trials.resume('b', 'regenerate', 19, { boot: 'u6' }));
});

test('租约容量不会被重复支配：两台竞争同一剩余额度', () => {
  const service = new AdmissionService({
    capacity: [{ sink: 's1', budget: 5 }],
    trials: [
      { id: 'p', unit: 'old', group: 'g1', phases: ['regenerate'], separable: [] },
      { id: 'q', unit: 'new', group: 'g1', phases: ['regenerate'], separable: [] },
    ],
    connections: [{ group: 'g1', sink: 's1' }],
  });
  const first = service.decide('p', { sink: 's1', demand: 4, at: 1 });
  const second = service.decide('q', { sink: 's1', demand: 4, at: 1 });
  assert.equal(first.admitted, true);
  assert.equal(second.admitted, false);
  assert.equal(second.reason, 'CONTINUOUS_NO_GUARANTEE');
  assert.equal(service.ledger.totals('s1').held, 4);
});

test('批次确认：可独立验证的结果先发，不可验证模值被拒且不重复入账', () => {
  const service = new AdmissionService(dataset);
  service.decide('b', { sink: 's1', demand: 4, at: 18, boot: 'u6' });
  const batch = service.confirmBatch('b', 'regenerate', 'm3');
  assert.equal(batch.amount, 2);
  assert.throws(() => service.confirmBatch('b', 'regenerate', 'm3'),
    error => error.code === 'DUP_BATCH');
  assert.throws(() => service.confirmBatch('b', 'regenerate', 'm1'),
    error => error.code === 'UNVERIFIABLE_BATCH');
  assert.equal(service.ledger.totals('s1').used, 8 + 2);
});

test('现场停止视图：已交结果片可独立提交，其余占额，下一位不能独立继续不可分段', () => {
  const service = new AdmissionService(dataset);
  service.decide('a', { sink: 's1', demand: 6, at: 10, boot: 'u1' });
  const view = service.stopView('a');
  const [prep, regenerate, stop] = view.phases;
  assert.equal(prep.independentlySubmittable, true);  // deliveries d1 已 received
  assert.equal(prep.stillHoldsCapacity, false);
  assert.equal(regenerate.independentlySubmittable, false);
  assert.equal(regenerate.stillHoldsCapacity, true);
  assert.equal(stop.stillHoldsCapacity, true);
  assert.equal(view.nextOperatorCanContinueIndependently, false);
  // 独立负载试验 c 的停止视图允许下一位继续
  service.decide('c', { demand: 0, at: 1 });
  assert.equal(service.stopView('c').nextOperatorCanContinueIndependently, true);
});

test('requested 只是申请显示：未准入前不持有容量，准入后才建租约', () => {
  const service = new AdmissionService(dataset);
  service.requestTrial('b', { sink: 's1', demand: 5, at: 18 });
  assert.equal(service.trials.trials.get('b').status, 'requested');
  assert.equal(service.ledger.totals('s1').held, 0);
  service.decide('b', { sink: 's1', demand: 5, at: 18, boot: 'u6' });
  assert.equal(service.ledger.totals('s1').held, 5);
});

test('中止前可申请独立场地复测，已开始结果片保留；中止释放租约', () => {
  const service = new AdmissionService(dataset);
  service.decide('b', { sink: 's1', demand: 4, at: 18, boot: 'u6' });
  service.confirmBatch('b', 'regenerate', 'm3');
  const retest = service.trials.requestRetest('b', { at: 19 });
  assert.equal(retest.independentVenue, true);
  assert.deepEqual(retest.keptResults.map(r => r.meterId), ['m3']);
  service.trials.abort('b', { at: 20, boot: 'u6' });
  assert.equal(service.ledger.totals('s1').held, 0);
  assert.equal(service.trials.trials.get('b').status, 'aborted');
});

test('账本幂等：重复释放/重复来源不二次入账；带核对量时部分核实部分归还', () => {
  const ledger = new Ledger([{ sink: 's1', budget: 10 }]);
  assert.equal(ledger.hold('s1', 6, { id: 'r1', key: 'k1', at: 1 }), true);
  assert.equal(ledger.addVerified('s1', 3, { id: 'm1', kind: 'meter' }), true);
  assert.equal(ledger.addVerified('s1', 3, { id: 'm1', kind: 'meter' }), false);
  const settled = ledger.release('k1', { id: 'rel1', amount: 2 });
  assert.deepEqual([settled.verified, settled.returned], [2, 4]);
  assert.equal(ledger.release('k1', { id: 'rel1', amount: 2 }), null);
  assert.deepEqual(ledger.totals('s1'),
    { sink: 's1', budget: 10, used: 5, held: 0, available: 5 });

  // 无 amount 的 released：值班员未核对到实际吸收，保留整体归还（资料 r4 口径）
  const ledger2 = new Ledger([{ sink: 's2', budget: 10 }]);
  ledger2.hold('s2', 6, { id: 'r2', key: 'k2', at: 1 });
  const full = ledger2.release('k2', { id: 'rel2' });
  assert.deepEqual([full.verified, full.returned], [0, 6]);
  assert.deepEqual(ledger2.totals('s2'),
    { sink: 's2', budget: 10, used: 0, held: 0, available: 10 });
});

test('状态机对未准入操作与未知计划给出明确错误码', () => {
  const ledger = new Ledger();
  const manager = new TrialManager({ ledger });
  manager.registerPlan({ id: 'z', unit: 'local', group: null, phases: ['hold'], separable: ['hold'] });
  assert.throws(() => manager.setPhase('z', 'hold', 'running'),
    error => error instanceof TrialError && error.code === 'NOT_ADMITTED');
  manager.request('z', { demand: 0 });
  manager.admit('z');
  assert.throws(() => manager.admit('z'), error => error.code === 'NOT_REQUESTED');
});
