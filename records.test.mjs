import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("同节拍的两台共享底板，后到座垫数据来自另一节目。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.deepEqual(records.programs.A.pattern,records.programs.B.pattern);
  assert.notDeepEqual(records.programs.A.pattern,records.programs["B-alt"].pattern);
  assert.notEqual(records.events[4].program,records.events[5].program);
});
