// Tests for the Cloudflare Workers port. These modules use only Web APIs
// (fetch, Web Crypto), so they run under Node as-is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, randomPassword } from '../worker/auth.js';
import { buildConfig } from '../worker/config.js';
import { monthlyLimitFor, isConfigured } from '../worker/agent.js';
import { esc } from '../worker/telegram.js';

test('PBKDF2 hashing round-trips', async () => {
  const { salt, hash } = await hashPassword('s3cret-pass');
  assert.equal(await verifyPassword('s3cret-pass', salt, hash), true);
  assert.equal(await verifyPassword('not-it', salt, hash), false);
});

test('randomPassword has the requested length and no look-alike characters', () => {
  const pw = randomPassword(20);
  assert.equal(pw.length, 20);
  assert.doesNotMatch(pw, /[0O1lI]/);
});

test('buildConfig trims trailing slashes and applies defaults', () => {
  const cfg = buildConfig({ SUPABASE_URL: 'https://x.supabase.co///', FREE_MONTHLY_TOKENS: '10' });
  assert.equal(cfg.supabaseUrl, 'https://x.supabase.co');
  assert.equal(cfg.freeMonthlyTokens, 10);
  assert.equal(cfg.proMonthlyTokens, 1000000);
  assert.equal(cfg.checkRetentionHours, 24);
});

test('the assistant picks the token cap from the plan', () => {
  const cfg = buildConfig({});
  assert.equal(monthlyLimitFor(cfg, { plan: 'pro' }), 1000000);
  assert.equal(monthlyLimitFor(cfg, { plan: 'free' }), 50000);
  assert.equal(isConfigured(cfg), false);
  assert.equal(isConfigured(buildConfig({ OPENAI_API_KEY: 'k' })), true);
});

test('esc escapes HTML for Telegram messages', () => {
  assert.equal(esc('<b>a & b</b>'), '&lt;b&gt;a &amp; b&lt;/b&gt;');
  assert.equal(esc(null), '');
});
