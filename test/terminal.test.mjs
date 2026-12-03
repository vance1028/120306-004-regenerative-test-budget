import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fetchDevice, readAll, readPage, postInbox, ProtocolError } from '../src/protocol.mjs';
import { AdmissionService } from '../src/service.mjs';

const file = fileURLToPath(new URL('../inputs.json', import.meta.url));
const program = fileURLToPath(new URL('../tools/device.mjs', import.meta.url));
const data = JSON.parse(await readFile(file, 'utf8'));

async function startDevice() {
  const child = spawn(process.execPath, [program, file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  const stdout = createInterface({ input: child.stdout });
  const first = await Promise.race([
    once(stdout, 'line'),
    exited.then(() => { throw new Error('设备进程未启动'); }),
  ]);
  const base = 'http://127.0.0.1:' + JSON.parse(first[0]).port;
  return { base, stop: async () => { child.kill(); await exited; } };
}

test('分页拉全量：offset 只是游标，重复读取结果一致', async () => {
  const { base, stop } = await startDevice();
  try {
    const p1 = await readPage(base, 'meters', 0, 2);
    assert.equal(p1.next, 2);
    assert.equal(p1.end, false);
    const p1Again = await readPage(base, 'meters', 0, 2);
    assert.deepEqual(p1Again, p1);
    const { records } = await readAll(base, 'meters', { limit: 1 });
    assert.deepEqual(records, data.meters);
    await assert.rejects(readPage(base, 'not-a-stream', 0, 5),
      error => error instanceof ProtocolError && error.status === 400);
  } finally {
    await stop();
  }
});

test('接入服务消费真实终端：乱序来件仍按 at 得到同样判定', async () => {
  const { base, stop } = await startDevice();
  try {
    const dataset = await fetchDevice(base, { limit: 3 });
    const service = new AdmissionService(dataset);
    const report = service.report();
    const byId = Object.fromEntries(report.meters.map(m => [m.id, m]));
    assert.equal(byId.m1.verdict, 'reject:unsigned-shared');
    assert.equal(byId.m2.verdict, 'verified-directional');
    assert.equal(byId.m3.verdict, 'sole-load-unsigned');
    assert.equal(byId.m4.verdict, 'reject:no-wiring');
    assert.deepEqual(report.ledger, [{ sink: 's1', budget: 22, used: 8, held: 0, available: 14 }]);
  } finally {
    await stop();
  }
});

test('多设备进程用不同端口并行接入互不干扰', async () => {
  const a = await startDevice();
  const b = await startDevice();
  try {
    const [da, db] = await Promise.all([fetchDevice(a.base), fetchDevice(b.base)]);
    assert.deepEqual(da, db);
    const sa = new AdmissionService(da);
    const sb = new AdmissionService(db);
    assert.deepEqual(sa.report().ledger, sb.report().ledger);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
  }
});

test('控制报文只返回收讫：业务动作仍由资料来件确认', async () => {
  const { base, stop } = await startDevice();
  try {
    const receipt = await postInbox(base, { id: 'msg-1', payload: { kind: 'observe' } });
    assert.deepEqual(receipt, { id: 'msg-1', kind: 'receipt' });
    // 收讫不会让资料流凭空多出业务记录
    const feed = await readAll(base, 'sinks');
    assert.equal(feed.records.length, data.sinks.length);
    await assert.rejects(postInbox(base, { payload: {} }),
      error => error instanceof ProtocolError);
  } finally {
    await stop();
  }
});
