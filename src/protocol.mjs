// 本机终端协议客户端。
// 现场终端只提供两个端点：
//   GET  /feed?stream=...&offset=...&limit=...  分页读来件，重复读同一偏移得到相同记录
//   POST /inbox  { id, payload }                仅返回收讫（202），不代表业务动作完成
// 偏移只是读取游标，不代表业务时刻，也不代表设备序号；业务顺序一律按记录自身的 at 重排。

const STREAMS = ['meters', 'sinks', 'trials', 'capacity', 'deliveries', 'connections'];

export class ProtocolError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'ProtocolError';
    this.status = status;
    this.body = body;
  }
}

async function getJson(base, path, signal) {
  const res = await fetch(new URL(path, base), {
    headers: { connection: 'close', accept: 'application/json' },
    signal: signal ?? AbortSignal.timeout(4000),
  });
  const body = await res.json();
  if (!res.ok) throw new ProtocolError(`终端返回 ${res.status}`, res.status, body);
  return body;
}

// 读取一页，原样返回 { stream, records, next, end }
export function readPage(base, stream, offset = 0, limit = 20, signal) {
  const path = `/feed?stream=${encodeURIComponent(stream)}&offset=${offset}&limit=${limit}`;
  return getJson(base, path, signal);
}

// 从偏移 0 开始翻完整个资料流；断点续读时可传入上次的 next。
export async function readAll(base, stream, { limit = 20, startOffset = 0, signal } = {}) {
  const records = [];
  let offset = startOffset;
  for (;;) {
    const page = await readPage(base, stream, offset, limit, signal);
    if (page.stream !== stream || !Array.isArray(page.records)) {
      throw new ProtocolError('资料流应答结构异常');
    }
    records.push(...page.records);
    if (page.end) return { records, next: page.next };
    if (page.next <= offset) throw new ProtocolError('终端未推进偏移，终止以避免死循环');
    offset = page.next;
  }
}

// 拉取一台本机设备上的全部资料流。
export async function fetchDevice(base, { streams = STREAMS, limit = 20, signal } = {}) {
  const dataset = {};
  for (const stream of streams) {
    const { records } = await readAll(base, stream, { limit, signal });
    dataset[stream] = records;
  }
  return dataset;
}

// 向设备收件箱投递报文。收讫只证明报文进入设备端；
// 业务动作是否成立，以后续 /feed 中对应的确认来件为准。
export async function postInbox(base, message, signal) {
  if (!message || typeof message !== 'object' || typeof message.id !== 'string' ||
      !message.id || !Object.hasOwn(message, 'payload')) {
    throw new ProtocolError('报文须含字符串 id 与 payload 字段');
  }
  const res = await fetch(new URL('/inbox', base), {
    method: 'POST',
    headers: { connection: 'close', 'content-type': 'application/json' },
    body: JSON.stringify(message),
    signal: signal ?? AbortSignal.timeout(4000),
  });
  const body = await res.json();
  if (res.status !== 202) throw new ProtocolError(`收件箱返回 ${res.status}`, res.status, body);
  return body;
}

export { STREAMS };
