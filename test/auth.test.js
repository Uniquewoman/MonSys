'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { hashPassword, verifyPassword, checkRateLimit } = require('../src/auth');

test('a hashed password verifies, a wrong one does not', () => {
  const { salt, hash } = hashPassword('correct horse');
  assert.equal(verifyPassword('correct horse', salt, hash), true);
  assert.equal(verifyPassword('wrong horse', salt, hash), false);
});

test('the same password gets a different salt each time', () => {
  const a = hashPassword('same');
  const b = hashPassword('same');
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.hash, b.hash);
});

test('verifyPassword rejects a missing salt or hash', () => {
  assert.equal(verifyPassword('x', '', 'abc'), false);
  assert.equal(verifyPassword('x', 'abc', ''), false);
});

test('checkRateLimit blocks after the limit and keeps buckets apart', () => {
  const ip = '203.0.113.' + Math.floor(Math.random() * 250);
  for (let i = 0; i < 3; i++) assert.equal(checkRateLimit(ip, 'login', 3), true);
  assert.equal(checkRateLimit(ip, 'login', 3), false);
  assert.equal(checkRateLimit(ip, 'signup', 3), true);
});
