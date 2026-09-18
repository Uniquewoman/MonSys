'use strict';
// Sets an account's password using the same PBKDF2 parameters the Cloudflare
// Worker uses, so credentials created here verify correctly on the Worker.
//
//   node scripts/reset-admin-password.js [username]
//
// Prints a freshly generated password once and marks the account as needing a
// password change on next login.

const crypto = require('crypto');
const { assertSupabaseConfigured } = require('../src/config');
const { db } = require('../src/supabase');

const ITERATIONS = 100000; // must match worker/auth.js
const KEY_BYTES = 32;      // 256 bits

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(password, salt, ITERATIONS, KEY_BYTES, 'sha256');
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

function randomPassword(length = 14) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return [...crypto.randomBytes(length)].map(b => alphabet[b % alphabet.length]).join('');
}

async function main() {
  assertSupabaseConfigured();
  const username = process.argv[2] || 'admin';

  const rows = await db.select('app_users', 'select=id,username&username=eq.' + encodeURIComponent(username));
  if (!rows.length) {
    console.error(`No account named "${username}".`);
    process.exit(1);
  }

  const password = randomPassword();
  const { salt, hash } = hashPassword(password);
  await db.update('app_users', 'id=eq.' + rows[0].id, {
    salt,
    hash,
    must_change_password: true
  });

  const line = '='.repeat(60);
  console.log(line);
  console.log('Password reset for: ' + username);
  console.log('New password: ' + password);
  console.log('Shown once. You will be asked to change it at next login.');
  console.log(line);
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
