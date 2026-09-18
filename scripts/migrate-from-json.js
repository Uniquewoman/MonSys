'use strict';
// One-time import of the old file-based data/db.json into Supabase.
// Safe to re-run: it skips anything already present (matched by name).
//
//   node scripts/migrate-from-json.js

const fs = require('fs');
const path = require('path');
const { assertSupabaseConfigured } = require('../src/config');
const { db } = require('../src/supabase');

const DB_FILE = path.join(__dirname, '..', 'data', 'db.json');

async function main() {
  assertSupabaseConfigured();

  if (!fs.existsSync(DB_FILE)) {
    console.log('No data/db.json found — nothing to migrate.');
    return;
  }
  const old = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));

  // --- users ---
  const existingUsers = await db.select('app_users', 'select=username');
  const haveUser = new Set(existingUsers.map(u => u.username));
  for (const u of old.users || []) {
    if (haveUser.has(u.username)) {
      console.log('user "' + u.username + '" already exists, skipping');
      continue;
    }
    await db.insert('app_users', {
      username: u.username,
      salt: u.salt,
      hash: u.hash,
      role: u.role,
      must_change_password: !!u.mustChangePassword
    });
    console.log('migrated user: ' + u.username);
  }

  // --- sites (old ids are remapped to the new generated uuids) ---
  const siteIdMap = {};
  const existingSites = await db.select('sites', 'select=id,name');
  for (const s of old.sites || []) {
    const match = existingSites.find(x => x.name === s.name);
    if (match) {
      siteIdMap[s.id] = match.id;
      console.log('site "' + s.name + '" already exists, reusing');
      continue;
    }
    const row = await db.insert('sites', { name: s.name });
    siteIdMap[s.id] = row.id;
    console.log('migrated site: ' + s.name);
  }

  // --- nodes ---
  const existingNodes = await db.select('nodes', 'select=id,name');
  for (const n of old.nodes || []) {
    if (existingNodes.find(x => x.name === n.name)) {
      console.log('node "' + n.name + '" already exists, skipping');
      continue;
    }
    const siteId = siteIdMap[n.siteId];
    if (!siteId) {
      console.warn('node "' + n.name + '" has no matching site, skipping');
      continue;
    }
    await db.insert('nodes', {
      site_id: siteId,
      name: n.name,
      kind: n.kind,
      monitor: n.monitor,
      thresholds: n.thresholds || {},
      status: n.status || 'unknown',
      manual_status: n.manualStatus || null,
      last_latency_ms: n.lastLatencyMs ?? null,
      last_check_at: n.lastCheckAt ? new Date(n.lastCheckAt).toISOString() : null,
      last_change_at: n.lastChangeAt ? new Date(n.lastChangeAt).toISOString() : null,
      last_error: n.lastError || null
    });
    console.log('migrated node: ' + n.name);
  }

  console.log('\nDone. Old data/db.json was left untouched as a backup.');
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
