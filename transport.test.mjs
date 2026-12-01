import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { lineDecoder, parseMessages, readSource } from './transport.mjs';

const wire = JSON.parse(await readFile(new URL('./fixtures/wire.json', import.meta.url), 'utf8'));

function messagesFromChunks(chunks) {
  const decoder = lineDecoder();
  const lines = [];
  for (const chunk of chunks) lines.push(...decoder.push(Buffer.from(chunk, 'hex')));
  lines.push(...decoder.end());
  return parseMessages(lines);
}

test('分片可按字节边界重组，行长与 UTF-8 字符被拆开也不影响解析', () => {
  const sessions = [...wire, [
    Buffer.from('{"channel":"事件","session":"x","record":') .toString('hex'),
    Buffer.from('{"device":"x","kind":"pressure","fit":1,"span":[0,1],"value":8}}\n')
      .toString('hex')
  ]];
  const messages = sessions.flatMap(messagesFromChunks);
  assert.equal(messages.length, 7);
  assert.equal(messages[0].channel, 'events');
  assert.equal(messages[0].session, 'p');
  assert.equal(messages.at(-1).channel, '事件');
  assert.equal(messages.at(-1).record.value, 8);
});

test('最后一行没有换行符也会解析，空行被忽略', () => {
  const lines = ['{"channel":"events","session":"a","record":{}}', '',
    '  ', '{"channel":"events","session":"b","record":{}}'];
  const parsed = parseMessages(lines);
  assert.deepEqual(parsed.map(item => item.session), ['a', 'b']);
});

test('报文结构不完整时给出行号', () => {
  assert.throws(() => parseMessages(['{"record":{}}']), /第 1 条报文缺少 channel 或 session/);
  assert.throws(() => parseMessages(['not json']), /第 1 条报文不是 JSON/);
  assert.throws(() => parseMessages(['{"channel":"a","session":"b"}']), /缺少 record/);
});

test('回环重放两段分片流后得到与 wire.json 相同的报文', async () => {
  let index = 0;
  const server = createServer(socket => {
    const chunks = wire[index++] ?? [];
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  try {
    const { port } = server.address();
    const collected = [];
    for (let round = 0; round < wire.length; round += 1) {
      const socket = connect({ host: '127.0.0.1', port });
      const chunks = [];
      for await (const chunk of socket) chunks.push(chunk);
      collected.push(...messagesFromChunks([
        Buffer.concat(chunks).toString('hex')
      ]));
    }
    assert.equal(collected.length, 6);
    assert.deepEqual(collected[0].record.device, 'p');
    assert.deepEqual(collected.at(-1).record.kind, 'alert-shown');
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('资料目录与报文流归一成同一 records 结构', async () => {
  const folder = await readSource('fixtures');
  const streamed = await readSource((async function* () {
    for (const chunks of wire) {
      for (const chunk of chunks) yield Buffer.from(chunk, 'hex');
    }
  })());
  assert.deepEqual(streamed.records.events, folder.records.events);
  assert.equal(streamed.channels.length, folder.records.events.length);
});
