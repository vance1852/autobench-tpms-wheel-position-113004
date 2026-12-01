import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { analyze, normalizeRecords, position } from './positioning.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/records.json', import.meta.url), 'utf8'));
const clone = value => structuredClone(value);

test('fixtures 全部激励推出唯一轮位：L=q R=p S=s', () => {
  const view = analyze(fixture);
  assert.deepEqual(view.evidence.latest.table, { L: 'q', R: 'p', S: 's' });
  assert.equal(view.evidence.latest.complete, true);
  assert.equal(view.evidence.latest.states, 1);
});

test('两轮共转只能收窄而不能命名；单轮实转才给出区别证据', () => {
  const view = analyze(fixture);
  const [together, single] = view.evidence.pairs;
  assert.deepEqual(together.wheels, ['L', 'R']);
  assert.equal(together.probes.length, 2);
  assert.deepEqual(single.wheels, ['L']);
  assert.equal(single.probes.length, 1);
  assert.equal(single.probes[0], 'q');

  const ambiguous = clone(fixture);
  ambiguous.events = ambiguous.events.filter(event =>
    !(event.kind === 'rotated' && event.wheels.length === 1));
  const narrowed = analyze(ambiguous);
  assert.deepEqual(narrowed.evidence.latest.wheelCandidates.L, ['p', 'q']);
  assert.deepEqual(narrowed.evidence.latest.wheelCandidates.R, ['p', 'q']);
  assert.deepEqual(narrowed.evidence.latest.table, { S: 's' });
  assert.equal(narrowed.evidence.latest.complete, false);
});

test('同一窗口出现两种模式但结果相同，不能当作两份可辨别证据', () => {
  const records = clone(fixture);
  records.events.splice(2, 0, {
    device: 'bench2',
    kind: 'rotated',
    fit: 2,
    wheels: ['L', 'R'],
    pulses: ['p', 'q'],
    span: [3, 4]
  });
  const view = analyze(records);
  const claims = view.evidence.claims.map(item => item.claim);
  assert.equal(claims.filter(claim => claim === 'redundant').length, 1);
  assert.equal(claims.at(-1), 'names');
  assert.deepEqual(view.evidence.latest.table, { L: 'q', R: 'p', S: 's' });
});

test('脉冲数与轮位数不符或探头重复时拒绝该激励', () => {
  assert.throws(() => {
    const records = clone(fixture);
    records.events[2].wheels = ['L', 'R'];
    analyze(records);
  }, /脉冲数量与轮位数量不符/);
  assert.throws(() => {
    const records = clone(fixture);
    records.events[2].pulses = ['q', 'q'];
    analyze(records);
  }, /同一探头不能同时位于两轮/);
});

test('未定位的低压保留可能轮位，不按正常也不归入单侧', () => {
  const records = clone(fixture);
  records.events = records.events.filter(event =>
    !(event.kind === 'rotated' && event.wheels.length === 1));
  const view = analyze(records);
  const alert = view.alerts.find(item => item.probe === 'p');
  assert.equal(alert.status, 'unpositioned');
  assert.deepEqual(alert.possibleWheels, ['L', 'R']);
  assert.equal(alert.resolution, 'active');
  const pending = view.pending.find(item => item.probe === 'p');
  assert.deepEqual(pending.possibleWheels, ['L', 'R']);
  assert.match(pending.note, /不按正常处理/);
  assert.equal(view.consistency.checks.find(item =>
    item.name === 'alerts-localized').ok, false);
});

test('低压区间跨阈值时保持不确定，不判正常也不判低压', () => {
  const records = clone(fixture);
  records.events[0].value = [6, 8];
  const view = analyze(records);
  assert.equal(view.pressures[0].status, 'uncertain');
  assert.equal(view.alerts[0].resolution, 'uncertain');
});

test('换位前的告警随探头接续到新轮位，而非切回旧装配', () => {
  const records = clone(fixture);
  records.events.push({
    device: 'car', kind: 'alert-shown', fit: 1, probe: 'p', position: 'L', at: 7
  });
  const view = analyze(records);
  const carried = view.alerts.find(item => item.fit === 1);
  assert.equal(carried.status, 'carried');
  assert.equal(carried.shownPosition, 'L');
  assert.equal(carried.currentPosition, 'R');
  assert.deepEqual(view.carryover.map(item => [item.from, item.to]), [['L', 'R']]);
});

test('低压缓解只在探头已定位且新值正常时才算清楚', () => {
  const records = clone(fixture);
  records.events.push({
    device: 'p', kind: 'pressure', fit: 3, span: [9, 10], value: [9, 9]
  });
  const view = analyze(records);
  assert.equal(view.alerts[0].resolution, 'cleared');
});

test('迟到的旧轮组表不会覆盖新表，并给出回切告警', () => {
  const records = clone(fixture);
  records.events.push({
    device: 'car',
    kind: 'active-map',
    fit: 1,
    table: { L: 'p', R: 'q', S: 's' },
    received: 10
  });
  const view = analyze(records);
  assert.equal(view.display.revertedToOld, true);
  assert.equal(view.display.carFit, 1);
  assert.equal(view.display.matchesTool, false);
  const names = view.consistency.checks.filter(item => !item.ok).map(item => item.name);
  assert.ok(names.includes('late-map'));
  assert.ok(names.includes('car-display'));
});

test('储位探头仍可能时同样不能借来完成轮位证据', () => {
  const records = clone(fixture);
  records.candidates.S = ['s', 'p'];
  records.events = records.events.filter(event => event.kind !== 'rotated');
  const view = analyze(records);
  assert.equal(view.evidence.latest.complete, false);
  assert.deepEqual(view.evidence.latest.table, {});
  assert.ok(view.evidence.latest.unknown.S);
  assert.ok(normalizeRecords(records).probes.includes('s'));
});

test('定位推演按 fit 稳定并可查每一步候选', () => {
  const result = position(fixture);
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].fit, 2);
  assert.deepEqual(result.steps[0].probeCandidates.p, ['R']);
  assert.deepEqual(result.steps[0].probeCandidates.s, ['S']);
});
