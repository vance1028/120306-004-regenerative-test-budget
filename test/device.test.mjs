import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(new URL('../inputs.json', import.meta.url));
const program = fileURLToPath(new URL('../tools/device.mjs', import.meta.url));
const data = JSON.parse(await readFile(file, 'utf8'));
const stream = "meters";

test('现场资料包含相互制约的来件', () => {
  assert.ok(data.meters.some((e,i)=>i>0&&e.at<data.meters[i-1].at)); assert.ok(data.trials.some(e=>e.group===null)); assert.ok(data.sinks.find(e=>e.kind==='move-request').at<data.sinks.find(e=>e.kind==='connect').at);
});

test('可重连分段读取，控制来件只返回收讫', { timeout: 8000 }, async t => {
  const child = spawn(process.execPath, [program, file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exited;
  });
  const stdout = createInterface({ input: child.stdout });
  const first = await Promise.race([
    once(stdout, 'line'),
    exited.then(() => { throw new Error('设备进程未启动'); }),
  ]);
  const origin = 'http://127.0.0.1:' + JSON.parse(first[0]).port;
  async function get(path, options = {}) {
    return fetch(origin + path, {
      headers: { connection: 'close', 'content-type': 'application/json' },
      signal: AbortSignal.timeout(2500),
      ...options,
    });
  }
  const feed = '/feed?stream=' + encodeURIComponent(stream);
  const firstPage = await (await get(feed + '&limit=1')).json();
  assert.deepEqual(firstPage, { stream, records: [data[stream][0]], next: 1, end: false });
  assert.deepEqual(await (await get(feed + '&limit=1')).json(), firstPage);
  const continuation = await (await get(feed + '&offset=' + firstPage.next + '&limit=100')).json();
  assert.equal(continuation.end, true);
  assert.deepEqual(continuation.records, data[stream].slice(1));

  const logged = once(stdout, 'line');
  const message = { id: 'local-42', payload: { kind: 'observe' } };
  const result = await get('/inbox', { method: 'POST', body: JSON.stringify(message) });
  assert.equal(result.status, 202);
  assert.deepEqual(await result.json(), { id: message.id, kind: 'receipt' });
  assert.deepEqual(JSON.parse((await logged)[0]), { message });
  const wrong = await get(feed + '&offset=2000');
  assert.equal(wrong.status, 400);
  await wrong.arrayBuffer();
});

