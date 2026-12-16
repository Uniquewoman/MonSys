'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  statusIsExpected,
  classifyHttp,
  classifyReachable,
  readJsonPath,
  severityForTransition
} = require('../src/checker');

const WARN = 800;
const CRIT = 2000;

test('statusIsExpected returns null when the node sets no expectation', () => {
  assert.equal(statusIsExpected(200, undefined), null);
  assert.equal(statusIsExpected(200, null), null);
  assert.equal(statusIsExpected(200, []), null);
});

test('statusIsExpected accepts a single code or a list', () => {
  assert.equal(statusIsExpected(401, 401), true);
  assert.equal(statusIsExpected(403, [401, 403]), true);
  assert.equal(statusIsExpected(200, ['401']), false);
});

test('classifyHttp maps status codes to health', () => {
  assert.equal(classifyHttp(200, 100, WARN, CRIT), 'up');
  assert.equal(classifyHttp(404, 100, WARN, CRIT), 'crit');
  assert.equal(classifyHttp(503, 100, WARN, CRIT), 'down');
  assert.equal(classifyHttp(0, null, WARN, CRIT), 'down');
});

test('classifyHttp degrades on slow responses', () => {
  assert.equal(classifyHttp(200, WARN + 1, WARN, CRIT), 'warn');
  assert.equal(classifyHttp(200, CRIT + 1, WARN, CRIT), 'crit');
});

test('classifyHttp treats an expected 401 as healthy', () => {
  assert.equal(classifyHttp(401, 100, WARN, CRIT, [401]), 'up');
});

test('classifyHttp flags an unexpected status even if it is a 2xx', () => {
  assert.equal(classifyHttp(200, 100, WARN, CRIT, [401]), 'crit');
  assert.equal(classifyHttp(502, 100, WARN, CRIT, [401]), 'down');
});

test('classifyReachable covers TCP and ping results', () => {
  assert.equal(classifyReachable(false, null, WARN, CRIT), 'down');
  assert.equal(classifyReachable(true, 50, WARN, CRIT), 'up');
  assert.equal(classifyReachable(true, WARN + 1, WARN, CRIT), 'warn');
  assert.equal(classifyReachable(true, CRIT + 1, WARN, CRIT), 'crit');
});

test('readJsonPath walks a dotted path', () => {
  const body = { nodes: { db: { status: 'ok' } } };
  assert.equal(readJsonPath(body, 'nodes.db.status'), 'ok');
  assert.equal(readJsonPath(body, 'nodes.cache.status'), undefined);
  assert.equal(readJsonPath(null, 'a'), undefined);
});

test('severityForTransition only reports recovery after a problem', () => {
  assert.equal(severityForTransition('up', 'down'), 'down');
  assert.equal(severityForTransition('up', 'crit'), 'crit');
  assert.equal(severityForTransition('up', 'warn'), 'warn');
  assert.equal(severityForTransition('down', 'up'), 'recovered');
  assert.equal(severityForTransition('up', 'up'), 'info');
});
