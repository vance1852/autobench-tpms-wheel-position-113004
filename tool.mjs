#!/usr/bin/env node
/**
 * 轮组登记与胎压联调命令行。
 *
 *   node tool.mjs                          读取 fixtures 并打印定位/告警报告
 *   node tool.mjs <资料目录>                读取指定目录（须带 manifest.json）
 *   node tool.mjs --wire                    解码 fixtures/wire.json 的分片并按行解析
 *   node tool.mjs --connect <host> <port>   从 TCP 读取换行分隔 JSON 后分析
 *   node tool.mjs --threshold <kPa>         覆盖记录中的低压阈值
 *   node tool.mjs --json ...                输出原始 JSON 视图
 *
 * 输入只使用互相重叠的读头窗口、角速度（实转）与合成胎压记录；
 * 旧表只是历史，定位完成前不据此写入位置或归并低压。
 */
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readSource, lineDecoder, parseMessages } from './transport.mjs';
import { analyze } from './positioning.mjs';

function parseArgs(argv) {
  const options = {
    json: false,
    wire: false,
    connect: null,
    threshold: null,
    target: 'fixtures'
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--wire') options.wire = true;
    else if (arg === '--threshold') {
      const value = Number(argv[index + 1]);
      if (!Number.isFinite(value)) throw new Error('--threshold 需要数值');
      options.threshold = value;
      index += 1;
    } else if (arg === '--connect') {
      const host = argv[index + 1];
      const port = argv[index + 2];
      if (!host || !port) throw new Error('--connect 需要 host 与 port');
      options.connect = { host, port: Number(port) };
      index += 2;
    } else if (arg.startsWith('--')) {
      throw new Error('未知参数 ' + arg);
    } else {
      options.target = arg;
    }
  }
  return options;
}

async function readWireFile(path = 'fixtures/wire.json') {
  const sessions = JSON.parse(await readFile(path, 'utf8'));
  const decoder = lineDecoder();
  const lines = [];
  for (const chunks of sessions) {
    for (const chunk of chunks) lines.push(...decoder.push(Buffer.from(chunk, 'hex')));
    lines.push(...decoder.end());
  }
  return parseMessages(lines);
}

async function readSocket({ host, port }) {
  const decoder = lineDecoder();
  const lines = [];
  const socket = connect({ host, port });
  for await (const chunk of socket) lines.push(...decoder.push(chunk));
  lines.push(...decoder.end());
  return parseMessages(lines);
}

function formatReport(view) {
  const lines = [];
  const latest = view.evidence.latest;
  lines.push('轮位：' + (latest
    ? Object.entries(latest.table)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([wheel, probe]) => wheel + '=' + probe)
      .join('  ') + (latest.complete ? '（齐备）' : '（未齐备）')
    : '尚无可用证据'));
  if (latest) {
    for (const [wheel, probes] of Object.entries(latest.wheelCandidates)) {
      if (probes.length > 1) {
        lines.push('  未定 ' + wheel + '：' + probes.join('/'));
      }
    }
  }
  lines.push('证据：');
  for (const pair of view.evidence.pairs) {
    lines.push('  fit ' + pair.fit + ' ' + pair.kind + ' ' +
      pair.wheels.join('+') + ' ↔ ' + pair.probes.join('+'));
  }
  lines.push('补测：' + view.plan.note);
  for (const step of view.plan.steps) {
    lines.push('  ' + step.kind + ' ' + step.wheels.join('+') +
      '（成本 ' + step.cost + '）');
  }
  lines.push('告警：');
  if (!view.alerts.length) lines.push('  无');
  for (const alert of view.alerts) {
    lines.push('  ' + alert.probe + ' 显示在 ' + alert.shownPosition +
      ' → ' + alert.status + ' / ' + alert.resolution +
      '：' + alert.note);
  }
  for (const item of view.pending) {
    lines.push('  未定位低压 ' + item.probe + ' [' + item.value.join('–') + '] ' +
      item.pressureStatus + '，可能轮位 ' + (item.possibleWheels.join('/') || '未知'));
  }
  lines.push('车端：' + (view.display.carFit === null
    ? '无轮位表'
    : 'fit ' + view.display.carFit + ' 收到于 ' + view.display.carReceived +
      (view.display.matchesExpected
        ? '，与定位一致'
        : '，与定位不一致（应按 fit ' + view.display.expectedFit +
          ' 的接续表显示）')));
  if (view.display.revertedToOld) {
    lines.push('  旧轮组表迟到补送，已按定位 fit ' + view.display.expectedFit +
      ' 接续，不回切旧装配');
  }
  if (view.display.latestAlerts.length) {
    lines.push('  车端告警：' + view.display.latestAlerts
      .map(item => item.probe + '@' + item.position)
      .join('  '));
  }
  const failed = view.consistency.checks.filter(check => !check.ok);
  if (failed.length) {
    lines.push('核对：');
    for (const check of failed) lines.push('  [' + check.level + '] ' + check.name +
      '：' + check.detail);
  } else {
    lines.push('核对：全部通过');
  }
  return lines.join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  let source;
  if (options.wire) {
    source = { records: { events: (await readWireFile(options.target === 'fixtures'
      ? 'fixtures/wire.json'
      : options.target)).map(message => message.record) } };
  } else if (options.connect) {
    source = { records: { events: (await readSocket(options.connect))
      .map(message => message.record) } };
  } else {
    source = await readSource(options.target);
  }
  const view = analyze(source.records, { threshold: options.threshold });
  if (options.json) console.log(JSON.stringify(view, null, 2));
  else console.log(formatReport(view));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

export { formatReport, readWireFile };
