import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("两轮共转只能核两个探头而未命名，单轮给区别证据。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.deepEqual(records.events[1].wheels,["L","R"]);
  assert.equal(records.events[2].pulses.length,1);
  assert.notEqual(records.events[3].fit,records.events[4].fit);
});
