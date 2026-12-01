/**
 * 轮位推定与告警接续。
 *
 * 输入是 fixtures/records.json 同结构的业务记录；输出是一份可序列化的视图，
 * 说明每个探头在各次实转之后是否已能落到唯一轮位、还缺哪次单轮/储位实扫，
 * 以及既有告警应当接续、改判还是保留不确定。
 *
 * 三条硬约束贯穿全部推定：
 *
 *  1. 只有互相重叠的读头窗口才能给出联合关系。一次在两轮上同时转动的激励
 *     只说明脉冲集合同时落在这两轮上，不说明哪只探头在哪一侧；只有单轮实转、
 *     对一侧读头的单次激励或独立位置实扫，才能把集合拆成单一轮位。
 *  2. 轮位映射是单射：同一只探头不能同时占两轮。每次激励的脉冲集合也必须是
 *     互不相同的探头，且数量与参与轮位一致；储位也一样，不能把仍可能在储位
 *     的探头拿来补足轮位证据。
 *  3. 尚不能定位的探头只保留“可能轮位”集合，不并入任何单侧；旧表只是历史，
 *     不作证据，也不在定位完成前把低压值归到某一侧。
 *
 * 激励记录中的每一条 rotated 都按物理事实当作证据；offers 只是可执行的
 * 检查菜单，用来在定位不完整时给出最小补测建议，并受 budget 约束。
 */

const DEFAULT_WHEELS = ['L', 'R', 'S'];
const ROTATION_KINDS = new Set(['spin-together', 'spin-single', 'scan-spare']);
const SINGLE_WHEEL_KINDS = new Set(['spin-single', 'scan-spare']);
const MAX_STATES = 20000;

const isPlainObject = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function uniqueSorted(values) {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function requireWheel(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError('轮位须为非空字符串');
  }
  return name;
}

function requireProbe(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError('探头须为非空字符串');
  }
  return name;
}

function requireFit(value, where) {
  if (!Number.isInteger(value)) throw new TypeError(where + '缺少数值 fit');
  return value;
}

function normalizeTable(table, where) {
  if (!isPlainObject(table)) throw new TypeError(where + '须为对象');
  const out = {};
  for (const [wheel, probe] of Object.entries(table)) {
    requireWheel(wheel);
    requireProbe(probe);
    out[wheel] = probe;
  }
  return out;
}

function normalizeCandidates(candidates) {
  const out = {};
  if (!isPlainObject(candidates)) return out;
  for (const [wheel, probes] of Object.entries(candidates)) {
    requireWheel(wheel);
    if (!Array.isArray(probes)) throw new TypeError('候选探头须为数组 ' + wheel);
    out[wheel] = uniqueSorted(probes.map(requireProbe));
  }
  return out;
}

/**
 * 归一化业务记录。未知字段被忽略，未知记录种类不参与推定。
 * 缺省值：threshold 为空表示无法判断低压；budget 为 Infinity。
 */
export function normalizeRecords(records) {
  if (!isPlainObject(records)) throw new TypeError('业务记录须为对象');
  const events = Array.isArray(records.events) ? records.events : [];
  if (!events.every(isPlainObject)) throw new TypeError('events 须为对象数组');

  const oldTable = isPlainObject(records.old) ? normalizeTable(records.old, '旧表') : {};
  const candidates = normalizeCandidates(records.candidates);

  const rotated = events.filter(event => event.kind === 'rotated');
  const maps = events.filter(event => event.kind === 'active-map');
  const pressures = events.filter(event => event.kind === 'pressure');
  const alerts = events.filter(event => event.kind === 'alert-shown');

  const wheelNames = [
    ...Object.keys(oldTable),
    ...Object.keys(candidates),
    ...rotated.flatMap(event => (Array.isArray(event.wheels) ? event.wheels : [])),
    ...maps.flatMap(event => (isPlainObject(event.table) ? Object.keys(event.table) : []))
  ].map(requireWheel);
  const wheels = uniqueSorted(wheelNames.length ? wheelNames : DEFAULT_WHEELS);

  const probes = [...new Set([
    ...Object.values(oldTable),
    ...Object.values(candidates).flat(),
    ...maps.flatMap(event =>
      isPlainObject(event.table) ? Object.values(event.table) : []),
    ...rotated.flatMap(event => (Array.isArray(event.pulses) ? event.pulses : [])),
    ...pressures.map(event => event.device).filter(value => typeof value === 'string'),
    ...alerts.map(event => event.probe).filter(value => typeof value === 'string')
  ])].sort((a, b) => a.localeCompare(b));

  const domains = {};
  for (const wheel of wheels) {
    const listed = candidates[wheel];
    domains[wheel] = listed && listed.length ? listed.slice() : probes.slice();
  }

  const offers = (Array.isArray(records.offers) ? records.offers : [])
    .filter(isPlainObject)
    .filter(offer => ROTATION_KINDS.has(offer.kind) && Array.isArray(offer.wheels))
    .map(offer => ({
      kind: offer.kind,
      wheels: uniqueSorted(offer.wheels.map(requireWheel)),
      cost: Number.isFinite(offer.cost) && offer.cost >= 0 ? offer.cost : 1
    }))
    // 共转本身不能命名左右，不作为补测手段。
    .filter(offer => SINGLE_WHEEL_KINDS.has(offer.kind) && offer.wheels.length === 1);

  return {
    wheels,
    probes,
    domains,
    candidates,
    oldTable,
    offers,
    threshold: Number.isFinite(records.threshold) ? records.threshold : null,
    budget: Number.isFinite(records.budget) ? records.budget : Infinity,
    fit: Number.isInteger(records.fit) ? records.fit : null,
    maps: maps.map(event => ({
      fit: requireFit(event.fit, 'active-map'),
      received: Number.isFinite(event.received) ? event.received : null,
      table: normalizeTable(event.table, '车端轮位表')
    })),
    rotated: rotated.map(event => normalizeRotation(event, wheels)),
    pressures: pressures.map(event => normalizePressure(event)),
    alerts: alerts.map(event => normalizeAlert(event))
  };
}

function normalizeRotation(event, wheels) {
  // 业务记录里实转一律记为 kind:"rotated"；具体是共转、单轮还是储位实扫
  // 由参与轮位（wheels）表达，检查菜单 offers 里的 kind 只是可执行方式。
  if (event.kind !== 'rotated') {
    throw new TypeError('回转记录种类须为 rotated：' + event.kind);
  }
  if (!Array.isArray(event.wheels) || event.wheels.length === 0) {
    throw new TypeError('回转记录缺少数轮位');
  }
  const wheelList = event.wheels.map(requireWheel);
  if (!Array.isArray(event.pulses)) throw new TypeError('回转记录缺少脉冲');
  const pulses = event.pulses.map(requireProbe);
  if (new Set(pulses).size !== pulses.length) {
    throw new Error('同一探头不能同时位于两轮：' + pulses.join(','));
  }
  if (pulses.length !== new Set(wheelList).size) {
    throw new Error('脉冲数量与轮位数量不符：' + wheelList.join(','));
  }
  for (const wheel of wheelList) {
    if (!wheels.includes(wheel)) {
      throw new Error('激励记录含未知轮位 ' + wheel);
    }
  }
  const fit = requireFit(event.fit, '回转记录');
  const span = normalizeSpan(event.span, '回转记录');
  return {
    kind: event.kind,
    wheels: uniqueSorted(wheelList),
    probes: uniqueSorted(pulses),
    fit,
    span
  };
}

function normalizePressure(event) {
  if (typeof event.device !== 'string') throw new TypeError('压力记录缺少探头');
  const fit = requireFit(event.fit, '压力记录');
  const value = normalizeValue(event.value);
  return { probe: event.device, fit, span: normalizeSpan(event.span, '压力记录'), value };
}

function normalizeAlert(event) {
  const probe = requireProbe(event.probe);
  return {
    probe,
    position: requireWheel(event.position),
    fit: requireFit(event.fit, '告警记录'),
    at: Number.isFinite(event.at) ? event.at : null
  };
}

function normalizeSpan(span, where) {
  if (!Array.isArray(span) || span.length !== 2 || !span.every(Number.isFinite)) {
    throw new TypeError(where + '缺少数值区间 span');
  }
  return [span[0], span[1]];
}

function normalizeValue(value) {
  if (Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)) {
    return value;
  }
  if (Number.isFinite(value)) return [value, value];
  throw new TypeError('压力值须为数值或两元区间');
}

/** 由单条激励产生一条联合关系：哪些轮位同时参与了这次读头窗口。 */
export function constraintOf(model, rotation) {
  return {
    fit: rotation.fit,
    kind: rotation.kind,
    wheels: rotation.wheels,
    probes: rotation.probes,
    span: rotation.span
  };
}

function stateKey(map) {
  return Object.keys(map).sort().map(wheel => wheel + '=' + map[wheel]).join('|');
}

function dedupeStates(states) {
  const seen = new Set();
  const out = [];
  for (const state of states) {
    const key = stateKey(state.map);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(state);
  }
  return out;
}

function permutations(items) {
  if (items.length <= 1) return [items.slice()];
  const out = [];
  for (let index = 0; index < items.length; index += 1) {
    const rest = items.slice(0, index).concat(items.slice(index + 1));
    for (const tail of permutations(rest)) out.push([items[index], ...tail]);
  }
  return out;
}

function enumerateAll(model) {
  // 穷举所有可能的单射映射。候选集合只是“可能范围”，不是证据；
  // 后续激励逐条收窄。候选范围过大时拒绝而不是给出错误结论。
  const order = model.wheels
    .slice()
    .sort((a, b) => model.domains[a].length - model.domains[b].length);
  const states = [];
  const used = new Set();
  const map = {};
  const walk = index => {
    if (states.length > MAX_STATES) {
      throw new Error('轮位组合过多，无法在有限时间内穷举');
    }
    if (index === order.length) {
      states.push({ map: { ...map } });
      return;
    }
    const wheel = order[index];
    for (const probe of model.domains[wheel]) {
      if (used.has(probe)) continue;
      map[wheel] = probe;
      used.add(probe);
      walk(index + 1);
      used.delete(probe);
      delete map[wheel];
    }
  };
  walk(0);
  return states;
}

/**
 * 把一条联合关系施加到既有状态上：轮位集合与脉冲集合的大小相同，
 * 因此只允许把脉冲重新排列到这些轮位上，其余轮位不变，且全局仍为单射。
 * 返回的 status 区分三种情况：
 *  - applied：约束缩小了可能映射；
 *  - alreadyConsistent：现有映射全部已满足该约束，没有再增加命名能力；
 *  - rejected：没有任何相容映射，由调用方记录而不清空既有结论。
 */
function applyRotation(model, states, rotation) {
  const wheels = rotation.wheels;
  const probes = rotation.probes;
  const satisfies = state => {
    const seen = new Set();
    for (const wheel of wheels) {
      const probe = state.map[wheel];
      if (!probes.includes(probe) || seen.has(probe)) return false;
      seen.add(probe);
    }
    return true;
  };

  if (states.every(satisfies)) {
    return { states, status: 'alreadyConsistent' };
  }

  const out = [];
  for (const state of states) {
    for (const assignment of permutations(probes)) {
      const map = { ...state.map };
      wheels.forEach((wheel, index) => {
        map[wheel] = assignment[index];
      });
      const seen = new Set();
      let valid = true;
      for (const wheel of model.wheels) {
        const probe = map[wheel];
        if (!probe || seen.has(probe)) {
          valid = false;
          break;
        }
        seen.add(probe);
      }
      if (valid) out.push({ map });
    }
  }
  const deduped = dedupeStates(out);
  return deduped.length
    ? { states: deduped, status: 'applied' }
    : { states: [], status: 'rejected' };
}

function summarizeStates(states, model) {
  const table = {};
  const wheelCandidates = {};
  const unknown = {};
  for (const wheel of model.wheels) {
    const values = new Set();
    let hole = false;
    for (const state of states) {
      if (state.map[wheel] === undefined) hole = true;
      else values.add(state.map[wheel]);
    }
    const sorted = uniqueSorted([...values]);
    wheelCandidates[wheel] = sorted;
    // 某轮在所有相容映射里都没有探头时，说明它仍可能是空位或
    // 探头尚未被任何窗口看到，不能把剩余候选误当成已定位。
    if (hole || sorted.length === 0) unknown[wheel] = true;
    if (!hole && sorted.length === 1) table[wheel] = sorted[0];
  }
  const probePositions = {};
  const probeCandidates = {};
  for (const probe of model.probes) {
    const positions = uniqueSorted(model.wheels.filter(wheel =>
      states.length > 0 && states.every(state => state.map[wheel] === probe)));
    const possible = uniqueSorted(model.wheels.filter(wheel =>
      states.some(state => state.map[wheel] === probe)));
    if (possible.length) {
      probePositions[probe] = positions;
      probeCandidates[probe] = possible;
    }
  }
  const unassigned = model.wheels.filter(wheel => !table[wheel]);
  return {
    states: states.length,
    table,
    wheelCandidates,
    probePositions,
    probeCandidates,
    unknown,
    complete: states.length > 0 && unassigned.length === 0 &&
      Object.keys(unknown).length === 0,
    unassigned,
    assignments: states.slice(0, 50).map(state => state.map)
  };
}

function stateSignature(states) {
  return states
    .map(state => stateKey(state.map))
    .sort()
    .join(';');
}

/**
 * 逐次 fit 推演轮位。每个 fit 使用该窗口内的全部激励，且只有满足全部
 * 联合关系的映射才保留。无法满足的激励会记入 rejected 而不清空既有状态。
 *
 * 同时逐条标注一次激励实际提供的能力（claim），用于补测计划和证据说明：
 *  - names：把参与者从多候选收窄到唯一命名；
 *  - narrows：可能映射严格减少，但仍无法单独命名（典型是两轮共转）；
 *  - confirms：与既有映射相容，但没有减少可能映射；
 *  - redundant：同窗另一模式已经产生同样的结果。不能仅因出现两条记录，
 *    就认为两种模式都可辨别；这种记录只计一次证据。
 *  - rejected：与既有定位不相容。
 */
export function position(records) {
  const model = normalizeRecords(records);
  const fits = [...new Set(model.rotated.map(rotation => rotation.fit))]
    .sort((a, b) => a - b);

  const steps = [];
  const claims = [];
  let states = null;
  for (const fit of fits) {
    const rotations = model.rotated.filter(rotation => rotation.fit === fit);
    const rejected = [];
    let current = states === null
      ? enumerateAll(model)
      : states.map(state => ({ map: { ...state.map } }));
    let resolved = rotationFitWheels(current, model);
    const seenSignatures = new Map();
    let everApplied = states !== null;

    for (const rotation of rotations) {
      const base = {
        fit,
        kind: rotation.kind,
        wheels: rotation.wheels,
        probes: rotation.probes,
        span: rotation.span
      };
      const outcome = applyRotation(model, current, rotation);
      if (outcome.status === 'rejected') {
        rejected.push({
          ...base,
          reason: '与既有定位不相容：探头可能仍在储位或已被定位到其他轮位'
        });
        claims.push({ ...base, claim: 'rejected', distinguishable: false });
        continue;
      }
      everApplied = true;
      const after = summarizeStates(outcome.states, model);
      const newlyNamed = model.wheels.filter(wheel =>
        after.table[wheel] && !resolved.has(wheel));
      const signature = stateSignature(outcome.states);
      const prior = seenSignatures.get(signature);
      let claim;
      let distinguishable;
      const allNamed = rotation.wheels.every(wheel => after.table[wheel]);
      if (prior) {
        claim = 'redundant';
        distinguishable = false;
      } else if (outcome.status === 'alreadyConsistent') {
        claim = 'confirms';
        distinguishable = false;
      } else if (allNamed) {
        claim = 'names';
        distinguishable = true;
      } else {
        claim = 'narrows';
        distinguishable = false;
      }
      if (!prior) seenSignatures.set(signature, rotation);
      current = outcome.states;
      newlyNamed.forEach(wheel => resolved.add(wheel));
      // 候选集合只描述“可能范围”。若某轮位在整个相容映射里都没有探头，
      // 那只是候选拼不出完整映射，不是已经定位；补测计划据此继续要求证据。
      const unmapped = model.wheels.filter(wheel =>
        current.every(state => state.map[wheel] === undefined));
      claims.push({
        ...base,
        claim,
        distinguishable,
        newlyNamed,
        unmapped,
        detail: claimDetail(claim, newlyNamed)
      });
    }

    // 逐条被拒的激励已在上面记入 rejected；这里只处理整个窗口都无可用
    // 证据的情况，不再重复罗列同一批拒绝项。
    if (!everApplied) current = [];

    steps.push({
      fit,
      rejected,
      ...summarizeStates(current, model)
    });
    states = current;
  }

  const withStates = steps.filter(step => step.states > 0);
  let latest = withStates.length
    ? withStates[withStates.length - 1]
    : null;
  if (!latest) {
    // 没有任何相容映射时，仍要如实报告每个轮位的候选范围，而不是
    // 把“未知”当成“已定位”或“正常”。此时 states=0，table 为空。
    latest = {
      fit: null,
      ...summarizeStates([], model),
      rejected: steps.flatMap(step => step.rejected)
    };
  }

  return {
    model,
    pairs: model.rotated.map(rotation => constraintOf(model, rotation)),
    claims,
    steps,
    latest: latest.states > 0 ? latest : latestWithCandidates(latest, model)
  };
}

/** 无相容映射时，用候选范围给出可能轮位，供告警保留影响范围。 */
function latestWithCandidates(latest, model) {
  const probeCandidates = {};
  for (const probe of model.probes) {
    const possible = model.wheels.filter(wheel =>
      model.domains[wheel].includes(probe));
    if (possible.length) probeCandidates[probe] = possible;
  }
  return {
    ...latest,
    probeCandidates,
    wheelCandidates: Object.fromEntries(model.wheels.map(wheel =>
      [wheel, model.domains[wheel].slice()])),
    complete: false,
    unassigned: model.wheels.slice(),
    unknown: Object.fromEntries(model.wheels.map(wheel => [wheel, true]))
  };
}

function rotationFitWheels(states, model) {
  return new Set(model.wheels.filter(wheel =>
    states.length > 0 && states.every(state => state.map[wheel]) &&
    new Set(states.map(state => state.map[wheel])).size === 1));
}

function claimDetail(claim, newlyNamed) {
  switch (claim) {
    case 'names':
      return '把参与轮位收窄到唯一探头：' + newlyNamed.join(',');
    case 'narrows':
      return '减少可能映射，但仍无法单独命名；需要单轮实转、单侧激励或独立实扫';
    case 'confirms':
      return '与既有映射相容，但没有新增命名能力';
    case 'redundant':
      return '同窗已有记录给出同样结果：只计一次证据，不能认为多一种模式就可辨别';
    default:
      return '';
  }
}

function pressureStatus(value, threshold) {
  if (threshold === null) return 'unknown';
  const [low, high] = value;
  if (high < threshold) return 'low';
  if (low >= threshold) return 'normal';
  return 'uncertain';
}

function lastForProbe(items, probe) {
  return items
    .filter(item => item.probe === probe)
    .sort((a, b) => a.fit - b.fit || (a.at ?? 0) - (b.at ?? 0))
    .at(-1) ?? null;
}

function possibleWheelsFor(model, latest, probe) {
  if (latest && latest.probeCandidates[probe]) return latest.probeCandidates[probe];
  if (latest && latest.states > 0) return [];
  return model.wheels.filter(wheel => model.domains[wheel].includes(probe));
}

function tablesEqual(left, right) {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, index) =>
    key === rightKeys[index] && left[key] === right[key]);
}

function latestMapSelection(maps) {
  const withFit = maps.filter(map => Number.isFinite(map.fit));
  if (!withFit.length) return null;
  const maxFit = Math.max(...withFit.map(map => map.fit));
  // 同一 fit 内按到达顺序取最后一份。
  const chosen = withFit
    .filter(map => map.fit === maxFit)
    .sort((a, b) => (a.received ?? -Infinity) - (b.received ?? -Infinity))
    .at(-1);
  // 车端“当前生效”的表按收到时间取最后一份；旧轮组表的 fit 更小，
  // 迟到补送时会排到前面而不会成为 current，从而被识别为回切风险。
  const current = withFit
    .slice()
    .sort((a, b) => (a.received ?? -Infinity) - (b.received ?? -Infinity) ||
      a.fit - b.fit)
    .at(-1);
  return { fit: maxFit, chosen, current };
}

/**
 * 告警定位与接续。
 *
 * 对每条 alert-shown：
 *  - confirmed：当前唯一轮位与显示位置一致。
 *  - carried：旧窗口的告警，探头已被重新定位，接续到新轮位。
 *  - mislocated：当前唯一轮位与显示位置不一致，且告警与定位同一窗口或更晚。
 *  - unpositioned：定位仍不唯一（或没有证据），显示位置无法核对；
 *    低压值保留可能轮位，不按正常处理，也不改判到某一侧。
 */
function diagnoseAlerts(model, result) {
  const latest = result.latest;
  const latestFit = latest ? latest.fit : null;
  const latestPressure = probe => lastForProbe(model.pressures, probe);
  const pressureAt = (probe, fit) => {
    const before = model.pressures
      .filter(reading => reading.probe === probe && reading.fit <= fit)
      .sort((a, b) => a.fit - b.fit);
    return before.at(-1) ?? latestPressure(probe);
  };

  return model.alerts
    .slice()
    .sort((a, b) => a.fit - b.fit || (a.at ?? 0) - (b.at ?? 0))
    .map(alert => {
      const possible = possibleWheelsFor(model, latest, alert.probe);
      const now = latestPressure(alert.probe);
      const then = pressureAt(alert.probe, alert.fit);
      const pressureNow = now ? pressureStatus(now.value, model.threshold) : 'unmeasured';
      const pressureThen = then ? pressureStatus(then.value, model.threshold) : 'unmeasured';

      let status;
      if (possible.length !== 1) {
        status = 'unpositioned';
      } else if (possible[0] === alert.position) {
        status = 'confirmed';
      } else if (latestFit !== null && alert.fit < latestFit) {
        status = 'carried';
      } else {
        status = 'mislocated';
      }

      let resolution;
      if (pressureNow === 'low') resolution = 'active';
      else if (pressureNow === 'normal' && pressureThen === 'low') {
        resolution = status === 'confirmed' || status === 'carried'
          ? 'cleared'
          : 'cleared-unlocated';
      } else if (pressureNow === 'normal') resolution = 'normal';
      else if (pressureNow === 'uncertain') resolution = 'uncertain';
      else resolution = 'unmeasured';

      return {
        probe: alert.probe,
        shownPosition: alert.position,
        fit: alert.fit,
        at: alert.at,
        status,
        possibleWheels: possible,
        currentPosition: possible.length === 1 ? possible[0] : null,
        pressureAtAlert: pressureThen,
        pressureNow,
        resolution,
        note: status === 'unpositioned'
          ? '定位未完成：保留可能轮位，不视为正常，也不归入单侧'
          : status === 'carried'
            ? '旧告警随探头接续到新轮位 ' + possible[0]
            : status === 'mislocated'
              ? '显示位置与定位不符，应改显示在 ' + possible[0]
              : '显示位置与定位一致'
      };
    });
}

function unresolvedIn(result, model) {
  const latest = result.latest;
  if (!latest) return model.wheels.slice();
  return model.wheels.filter(wheel =>
    !latest.complete || latest.wheelCandidates[wheel].length !== 1 ||
    latest.table[wheel] === undefined);
}

function planTests(model, result) {
  const offers = model.offers
    .sort((a, b) => a.cost - b.cost || a.wheels[0].localeCompare(b.wheels[0]));

  const steps = [];
  const covered = new Set();
  let cost = 0;
  // 一次单轮/储位检查也能间接命名其他轮：例如单轮 L=q 后，原先的
  // “两轮共转 L+R=p+q”会把 p 钉到 R。因此每加一步都按已执行再推演，
  // 已解除的轮位不再重复计费。
  let probeResult = result;
  for (let guard = 0; guard < model.wheels.length + 1; guard += 1) {
    const pending = unresolvedIn(probeResult, model);
    const option = offers.find(item =>
      pending.includes(item.wheels[0]) && !covered.has(item.wheels[0]));
    if (!option) break;
    covered.add(option.wheels[0]);
    steps.push({ wheels: option.wheels, kind: option.kind, cost: option.cost });
    cost += option.cost;
    probeResult = position(withHypothetical(result, model, option));
  }
  const remaining = unresolvedIn(probeResult, model);
  const uncovered = remaining.filter(wheel => !covered.has(wheel));
  const withinBudget = cost <= model.budget;
  return {
    unresolvedWheels: remaining,
    steps,
    uncovered,
    cost,
    budget: model.budget,
    withinBudget,
    note: remaining.length === 0
      ? (steps.length
        ? '按计划补测后轮位齐备；已证位置维持日常告警'
        : '轮位齐备，无需补测；已证位置维持日常告警')
      : withinBudget
        ? '按预算补测未定轮位，已证位置不动'
        : '可用检查预算不足，未定轮位继续保留可能范围'
  };
}

/**
 * 把一次候选检查当成已执行来推演：单轮/储位实扫会带回该轮位的脉冲。
 * 这里用候选集合里与既有状态相容的探头模拟；只用于补测计划，不写回结论。
 */
function withHypothetical(result, model, option) {
  const records = {
    old: model.oldTable,
    candidates: model.candidates,
    threshold: model.threshold,
    budget: model.budget,
    offers: model.offers,
    events: [
      ...model.maps.map(map => ({
        device: 'car',
        kind: 'active-map',
        fit: map.fit,
        table: map.table,
        received: map.received
      })),
      ...model.rotated.map(rotation => ({
        device: 'bench',
        kind: 'rotated',
        fit: rotation.fit,
        wheels: rotation.wheels,
        pulses: rotation.probes,
        span: rotation.span
      }))
    ]
  };
  const latest = result.latest;
  const wheel = option.wheels[0];
  // 用当前任一相容映射模拟：该检查会带回该轮位实际装的探头。
  // 只用于计划推演，不写回结论。
  const probe = latest
    ? (latest.assignments.find(state => state[wheel])?.[wheel] ?? null)
    : (enumerateAll(model)[0]?.map[wheel] ?? null);
  if (probe) {
    records.events.push({
      device: 'bench',
      kind: 'rotated',
      fit: (latest ? latest.fit : 0) + 1,
      wheels: [wheel],
      pulses: [probe],
      span: [0, 0]
    });
  }
  return records;
}

function pendingLows(model, result, alerts) {
  const latest = result.latest;
  const pending = [];
  for (const reading of model.pressures) {
    const status = pressureStatus(reading.value, model.threshold);
    if (status !== 'low' && status !== 'uncertain') continue;
    const possible = possibleWheelsFor(model, latest, reading.probe);
    if (possible.length === 1) continue;
    const alert = alerts.find(item => item.probe === reading.probe);
    pending.push({
      probe: reading.probe,
      fit: reading.fit,
      span: reading.span,
      value: reading.value,
      pressureStatus: status,
      possibleWheels: possible,
      alertShown: alert ? alert.shownPosition : null,
      note: '定位未完成：保留影响范围 ' + (possible.join('/') || '未知') +
        '，不按正常处理，也不归入单侧'
    });
  }
  return pending;
}

function buildDisplay(model, latest) {
  const selection = latestMapSelection(model.maps);
  const toolTable = latest ? latest.table : {};
  const selected = selection?.chosen?.table ?? {};
  const actual = selection?.current?.table ?? {};
  const latestAlerts = {};
  for (const alert of model.alerts) {
    const existing = latestAlerts[alert.probe];
    if (!existing || (alert.at ?? 0) >= (existing.at ?? 0)) {
      latestAlerts[alert.probe] = alert;
    }
  }
  return {
    toolTable,
    // 车端实际上次收到的表（可能是迟到的旧表）。
    carTable: actual,
    // 按定位接续后应下发/应显示的表；若车端收到旧表，用它投影而不是回切。
    expectedTable: selected,
    carFit: selection?.current?.fit ?? null,
    carReceived: selection?.current?.received ?? null,
    expectedFit: selection?.chosen?.fit ?? null,
    matchesTool: latest ? tablesEqual(actual, toolTable) : false,
    matchesExpected: latest ? tablesEqual(actual, selected) : false,
    revertedToOld: Boolean(
      selection && selection.current &&
      selection.chosen && selection.current.fit < selection.chosen.fit
    ),
    latestAlerts: Object.values(latestAlerts)
  };
}

function consistencyChecks(model, result, alerts, display) {
  const checks = [];
  const push = (name, ok, level, detail) => {
    checks.push({ name, ok, level, detail });
  };

  const duplicateTables = model.maps.filter(map => {
    const values = Object.values(map.table);
    return new Set(values).size !== values.length;
  });
  push(
    'table-injective',
    duplicateTables.length === 0,
    'error',
    duplicateTables.length
      ? '车端表把同一探头写入两个轮位：fit ' +
        duplicateTables.map(map => map.fit).join(',')
      : '每份车端轮位表同一探头只出现一次'
  );

  const conflicts = result.steps.filter(step => step.rejected.length > 0);
  push(
    'evidence-consistent',
    conflicts.length === 0,
    'error',
    conflicts.length
      ? conflicts.map(step =>
        'fit ' + step.fit + ' 拒绝 ' + step.rejected
          .map(item => item.wheels.join('+') + ':' + item.probes.join('+'))
          .join('、')).join('；')
      : '全部激励与轮位映射相容'
  );

  const unverified = alerts.filter(alert => alert.status === 'unpositioned');
  push(
    'alerts-localized',
    unverified.length === 0,
    'warn',
    unverified.length
      ? '仍有 ' + unverified.length + ' 条告警的探头未定位，保留可能范围'
      : '告警位置均可由定位核对'
  );

  const selection = latestMapSelection(model.maps);
  const late = selection && selection.chosen
    ? model.maps.filter(map =>
      map.fit < selection.chosen.fit &&
      (map.received ?? -Infinity) > (selection.chosen.received ?? -Infinity))
    : [];
  push(
    'late-map',
    late.length === 0,
    'warn',
    late.length
      ? '旧轮组表迟到补送，未用其覆盖 fit ' + selection.chosen.fit
      : '没有迟到的旧轮组表'
  );

  push(
    'car-display',
    !display.revertedToOld,
    'warn',
    display.revertedToOld
      ? '车端最近收到的仍是旧装配 fit ' + display.carFit + '，投影按定位 fit ' +
        (result.latest?.fit ?? '—') + ' 接续'
      : '车端当前生效表与最近定位窗口一致'
  );

  const locatedLows = model.pressures.filter(reading =>
    pressureStatus(reading.value, model.threshold) === 'low' &&
    possibleWheelsFor(model, result.latest, reading.probe).length === 1);
  const unalerted = locatedLows.filter(reading =>
    !model.alerts.some(alert => alert.probe === reading.probe));
  push(
    'low-with-alert',
    unalerted.length === 0,
    'warn',
    unalerted.length
      ? '已定位低压未显示告警：' + unalerted.map(item => item.probe).join(',')
      : '所有已定位低压都有对应告警记录'
  );

  return {
    ok: checks.every(check => check.ok || check.level !== 'error'),
    checks
  };
}

/**
 * 生成完整视图：定位形成证据、补测计划、告警接续、未定位低压与一致性核对。
 */
export function analyze(records, options = {}) {
  const result = position(records);
  const model = result.model;
  if (Number.isFinite(options.threshold)) model.threshold = options.threshold;
  const alerts = diagnoseAlerts(model, result);
  const display = buildDisplay(model, result.latest);
  return {
    basis: {
      wheels: model.wheels,
      probes: model.probes,
      threshold: model.threshold,
      budget: model.budget
    },
    evidence: {
      pairs: result.pairs,
      claims: result.claims,
      steps: result.steps.map(step => ({
        fit: step.fit,
        states: step.states,
        table: step.table,
        wheelCandidates: step.wheelCandidates,
        probePositions: step.probePositions,
        probeCandidates: step.probeCandidates,
        complete: step.complete,
        unknown: step.unknown,
        rejected: step.rejected
      })),
      latest: result.latest
        ? {
            fit: result.latest.fit,
            states: result.latest.states,
            table: result.latest.table,
            wheelCandidates: result.latest.wheelCandidates,
            probePositions: result.latest.probePositions,
            probeCandidates: result.latest.probeCandidates,
            unknown: result.latest.unknown ?? {},
            complete: result.latest.complete,
            unassigned: result.latest.unassigned
          }
        : null
    },
    plan: planTests(model, result),
    pressures: model.pressures
      .slice()
      .sort((a, b) => a.fit - b.fit)
      .map(reading => ({
        probe: reading.probe,
        fit: reading.fit,
        span: reading.span,
        value: reading.value,
        status: pressureStatus(reading.value, model.threshold)
      })),
    alerts,
    carryover: alerts
      .filter(alert => alert.status === 'carried')
      .map(alert => ({
        probe: alert.probe,
        from: alert.shownPosition,
        to: alert.currentPosition,
        fit: alert.fit,
        resolution: alert.resolution
      })),
    pending: pendingLows(model, result, alerts),
    display,
    consistency: consistencyChecks(model, result, alerts, display)
  };
}
