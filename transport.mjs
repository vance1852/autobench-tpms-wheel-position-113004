import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { readInput } from './input.mjs';

/**
 * 读取一个“资料目录”或一对 TCP 分片流，并归一成同一结构：
 *   { programme: Buffer, records: object, channels: [{channel, session, record}] }
 *
 * 资料目录：manifest.json 核对 program.txt / records.json 的原始 SHA-256，
 * 然后按位置读取。TCP：每行一条 JSON，分片边界没有消息含义，因此统一先做
 * 行缓冲再解析；channel 标明记录种类，session 是来源局部键，只有二者同时
 * 相同才视为同一会话，不同连接之间不串号。
 */
export async function readSource(target = 'fixtures') {
  if (typeof target === 'string') return readFolder(target);
  if (target && typeof target[Symbol.asyncIterator] === 'function') {
    return readStream(target);
  }
  throw new TypeError('读取目标须为目录路径或异步字节流');
}

async function readFolder(folder) {
  const { source, records } = await readInput(folder);
  return {
    programme: source,
    records,
    channels: records.events.map(record => ({
      channel: 'events',
      session: record.device ?? null,
      record
    }))
  };
}

/**
 * 按行切分字节流。CRLF 也接受；空行忽略；最后一行即使没有换行符也会解析。
 * 分片可以落在任意字节中间，包括多字节 UTF-8 字符中间，因此按字节缓冲。
 */
export function lineDecoder() {
  let pending = Buffer.alloc(0);
  return {
    push(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      pending = Buffer.concat([pending, buffer]);
      const out = [];
      let index;
      while ((index = pending.indexOf(0x0a)) !== -1) {
        const line = pending.subarray(0, index);
        pending = pending.subarray(index + 1);
        const text = line.toString('utf8').replace(/\r$/, '').trim();
        if (text) out.push(text);
      }
      return out;
    },
    end() {
      const text = pending.toString('utf8').trim();
      pending = Buffer.alloc(0);
      return text ? [text] : [];
    }
  };
}

export function parseMessages(lines) {
  return lines
    .map(line => (typeof line === 'string' ? line.trim() : line))
    .filter(line => line !== '')
    .map((line, index) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        throw new Error('第 ' + (index + 1) + ' 条报文不是 JSON：' + error.message);
      }
      if (!message || typeof message !== 'object') {
        throw new TypeError('第 ' + (index + 1) + ' 条报文须为对象');
      }
      if (typeof message.channel !== 'string' || typeof message.session !== 'string') {
        throw new TypeError('第 ' + (index + 1) + ' 条报文缺少 channel 或 session');
      }
      if (!message.record || typeof message.record !== 'object') {
        throw new TypeError('第 ' + (index + 1) + ' 条报文缺少 record');
      }
      return {
        channel: message.channel,
        session: message.session,
        record: message.record
      };
    });
}

async function readStream(stream) {
  const decoder = lineDecoder();
  const lines = [];
  for await (const chunk of stream) lines.push(...decoder.push(chunk));
  lines.push(...decoder.end());
  const channels = parseMessages(lines);
  return {
    programme: null,
    records: {
      events: channels
        .filter(item => item.channel === 'events')
        .map(item => item.record)
    },
    channels
  };
}

/**
 * 在回环地址上把分片重放出去，客户端重新连接读取。仅用于联调与测试；
 * 返回按连接收集的报文，便于和输入核对。
 */
export async function replay(chunksPerSession, host = '127.0.0.1') {
  const received = [];
  let index = 0;
  const server = createServer(socket => {
    const chunks = chunksPerSession[index++] ?? [];
    for (const chunk of chunks) {
      socket.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'hex'));
    }
    socket.end();
  });
  server.listen({ host, port: 0 });
  await once(server, 'listening');
  const { port } = server.address();
  try {
    for (let session = 0; session < chunksPerSession.length; session += 1) {
      const socket = connect({ host, port });
      const chunks = [];
      for await (const chunk of socket) chunks.push(chunk);
      received.push(chunks);
    }
  } finally {
    server.close();
    await once(server, 'close');
  }
  return received;
}
