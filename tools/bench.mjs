// 台架接入与试验准入 CLI（本机合成终端联调用）。
//
// 用法：
//   node tools/bench.mjs <设备URL或资料JSON路径> report
//   node tools/bench.mjs <目标> decide <试验id> --sink s1 --demand 5 --at 18
//   node tools/bench.mjs <目标> suspend <试验id> [--phase regenerate]
//   node tools/bench.mjs <目标> resume  <试验id> [--phase regenerate] [--boot u6]
//   node tools/bench.mjs <目标> confirm <试验id> <阶段> <仪表id>
//   node tools/bench.mjs <目标> stop-view <试验id>
//   node tools/bench.mjs <目标> scenario        # 资料全生命周期走查
// 加 --post 时把决策报文投到设备 /inbox（只拿收讫，业务以资料来件为准）。
//
// 单次命令在独立进程内重建模型；完整有状态流程见 scenario 与 test/。

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { fetchDevice, postInbox } from '../src/protocol.mjs';
import { AdmissionService } from '../src/service.mjs';

const VALUE_FLAGS = new Set(['sink', 'demand', 'at', 'phase', 'boot', 'meter']);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) { positional.push(token); continue; }
    const key = token.slice(2);
    if (VALUE_FLAGS.has(key)) { flags[key] = argv[++i]; }
    else flags[key] = true;
  }
  return { flags, positional };
}

async function loadDataset(target) {
  if (/^https?:\/\//.test(target)) return fetchDevice(target);
  return JSON.parse(await readFile(target, 'utf8'));
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function maybePost(target, flags, message) {
  if (!flags.post || !/^https?:\/\//.test(target)) return null;
  return postInbox(target, message);
}

// 资料全生命周期走查：把题面规则在 inputs.json 上跑一遍。
function runScenario(service) {
  const out = { steps: [] };
  const keep = (title, value) => out.steps.push({ title, ...value });

  // 1. 仪表判定：m1 共享支路无方向、m2 方向回馈、m3 唯一负载模值、m4 接线窗口外
  keep('仪表来件判定', { meters: service.report().meters });

  // 2. 移动窗口：t13 申请、t17 实际接好；t15 新回馈试验被拒，独立负载可办
  keep('t15 共享回馈试验（移动未接好，应拒绝）',
    service.decide('b', { sink: 's1', demand: 3, at: 15 }));
  keep('t15 独立负载试验（应放行）', service.decide('c', { demand: 0, at: 15 }));

  // 3. t18 接好后连续回馈容量不足时的两种出路
  keep('t18 连续回馈试验（容量口径判定）',
    service.decide('b', { sink: 's1', demand: 30, at: 18 }));
  const admitted = service.decide('b', { sink: 's1', demand: 4, at: 18, boot: 'u6' });
  keep('t18 同计划改为可保证容量（应准入并建租约）', admitted);

  // 4. 分段中止/恢复，租约保留；围栏不符的恢复被拒
  keep('分段中止 regenerate', service.trials.suspend('b', 'regenerate', 19));
  keep('错误 boot 恢复（应拒绝）', (() => {
    try { return service.trials.resume('b', 'regenerate', 19, { boot: 'u9' }); }
    catch (error) { return { error: error.code, message: error.message }; }
  })());
  keep('正确 boot 恢复', service.trials.resume('b', 'regenerate', 19, { boot: 'u6' }));

  // 5. 批次确认：g2 唯一负载模值 m3 可确认；共享支路的 m1 类读数会被拒
  keep('确认 m3 唯一负载批次（g2 支路唯一方向负载）', (() => {
    try { return service.confirmBatch('b', 'regenerate', 'm3'); }
    catch (error) { return { error: error.code, message: error.message }; }
  })());
  keep('确认 m1 共享支路模值（应拒绝，方向不可独立验证）', (() => {
    try { return service.confirmBatch('b', 'regenerate', 'm1'); }
    catch (error) { return { error: error.code, message: error.message }; }
  })());

  // 6. 试验 a 的现场停止视图：prep 已 received 可独立提交，其余仍占额度
  service.decide('a', { sink: 's1', demand: 6, at: 10, boot: 'u1' });
  keep('试验 a 现场停止视图', service.stopView('a'));

  // 7. 物证三类区分与最终容量账
  keep('物证清单（仪表复位/接线重接/实际吸收量）', { evidence: service.report().evidence });
  keep('共享装置容量账', { ledger: service.report().ledger });
  return out;
}

async function main() {
  const [target, command, ...rest] = process.argv.slice(2);
  if (!target || !command) throw new Error('用法：node tools/bench.mjs <设备URL或资料路径> <命令>');
  const { flags, positional } = parseArgs(rest);
  const dataset = await loadDataset(target);
  const service = new AdmissionService(dataset, { now: Number(flags.at ?? 0) });

  // suspend/resume/confirm/stop-view 针对已准入试验；单进程命令内先按同一参数补齐准入。
  const ensureAdmitted = (trialId) => {
    const trial = service.trials.trials.get(trialId);
    if (!trial || trial.status !== 'defined') return;
    if (trial.group == null) service.decide(trialId, { demand: 0, at: Number(flags.at ?? 0) });
    else service.decide(trialId, {
      sink: flags.sink, demand: Number(flags.demand ?? 0),
      at: Number(flags.at ?? 0), boot: flags.boot ?? null,
    });
  };

  let result;
  switch (command) {
    case 'report':
      result = service.report();
      break;
    case 'decide':
      result = service.decide(positional[0], {
        sink: flags.sink, demand: Number(flags.demand ?? 0),
        at: Number(flags.at ?? 0), boot: flags.boot ?? null,
      });
      break;
    case 'suspend':
      ensureAdmitted(positional[0]);
      result = service.trials.suspend(positional[0], flags.phase ?? null,
        Number(flags.at ?? service.trials.now));
      break;
    case 'resume':
      ensureAdmitted(positional[0]);
      result = service.trials.resume(positional[0], flags.phase ?? null,
        Number(flags.at ?? service.trials.now), { boot: flags.boot ?? null });
      break;
    case 'confirm':
      ensureAdmitted(positional[0]);
      result = service.confirmBatch(positional[0], positional[1], positional[2],
        { at: Number(flags.at ?? service.trials.now) });
      break;
    case 'stop-view':
      result = service.stopView(positional[0]);
      break;
    case 'scenario':
      result = runScenario(service);
      break;
    default:
      throw new Error(`未知命令 ${command}`);
  }

  print(result);
  const receipt = await maybePost(target, flags,
    { id: `bench-${command}-${Date.now()}`, payload: result });
  if (receipt) print({ inboxReceipt: receipt });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stdout.write(`${JSON.stringify({ error: error.code ?? 'ERROR', message: error.message })}\n`);
    process.exitCode = 1;
  });
}
