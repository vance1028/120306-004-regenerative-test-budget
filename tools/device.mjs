import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

function reply(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

export function createDevice(source, receive) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/feed') {
      const stream = url.searchParams.get('stream');
      const rawOffset = url.searchParams.get('offset') ?? '0';
      const rawLimit = url.searchParams.get('limit') ?? '20';
      const offset = Number(rawOffset);
      const limit = Number(rawLimit);
      const entries = typeof stream === 'string' && Object.hasOwn(source, stream) && source[stream];
      if (!Array.isArray(entries) || !/^[0-9]+$/.test(rawOffset) || !/^[0-9]+$/.test(rawLimit) ||
          !Number.isSafeInteger(offset) || offset > entries.length || limit < 1 || limit > 100) {
        reply(res, 400, { error: '资料流或读数范围无效' });
        return;
      }
      const records = entries.slice(offset, offset + limit);
      const next = offset + records.length;
      reply(res, 200, { stream, records, next, end: next === entries.length });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/inbox') {
      try {
        const blocks = [];
        let bytes = 0;
        for await (const block of req) {
          bytes += block.length;
          if (bytes > 65536) throw new Error('报文过长');
          blocks.push(block);
        }
        const message = JSON.parse(Buffer.concat(blocks).toString('utf8'));
        if (!message || Array.isArray(message) || typeof message !== 'object' ||
            typeof message.id !== 'string' || !message.id || !Object.hasOwn(message, 'payload')) {
          throw new Error('报文须含 id 与 payload');
        }
        receive(message);
        reply(res, 202, { id: message.id, kind: 'receipt' });
      } catch (error) {
        reply(res, 400, { error: error.message });
      }
      return;
    }
    reply(res, 404, { error: '本机端点不存在' });
  });
}

async function main() {
  const [filename, rawPort = '0'] = process.argv.slice(2);
  const port = Number(rawPort);
  if (!filename || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('须提供资料路径与有效端口');
  const source = JSON.parse(await readFile(filename, 'utf8'));
  const server = createDevice(source, message => console.log(JSON.stringify({ message })));
  server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

