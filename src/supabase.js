'use strict';
const { config } = require('./config');

// Thin PostgREST client. The service-role key bypasses row level security,
// which is exactly why it must never reach the browser — every call in here
// runs server-side only.
function headers(extra) {
  return Object.assign(
    {
      apikey: config.supabaseServiceKey,
      Authorization: 'Bearer ' + config.supabaseServiceKey,
      'Content-Type': 'application/json'
    },
    extra || {}
  );
}

async function request(method, pathAndQuery, body, extraHeaders) {
  const url = config.supabaseUrl + '/rest/v1' + pathAndQuery;
  const res = await fetch(url, {
    method,
    headers: headers(extraHeaders),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      'Supabase ' + method + ' ' + pathAndQuery + ' failed (' + res.status + '): ' + text
    );
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    return text;
  }
}

const db = {
  select(table, query) {
    return request('GET', '/' + table + (query ? '?' + query : ''));
  },

  async selectOne(table, query) {
    const rows = await request('GET', '/' + table + '?' + query + '&limit=1');
    return rows && rows.length ? rows[0] : null;
  },

  async insert(table, row) {
    const rows = await request('POST', '/' + table, row, { Prefer: 'return=representation' });
    return Array.isArray(rows) ? rows[0] : rows;
  },

  async update(table, query, patch) {
    const rows = await request('PATCH', '/' + table + '?' + query, patch, {
      Prefer: 'return=representation'
    });
    return Array.isArray(rows) ? rows[0] : rows;
  },

  async upsert(table, row) {
    const rows = await request('POST', '/' + table, row, {
      Prefer: 'return=representation,resolution=merge-duplicates'
    });
    return Array.isArray(rows) ? rows[0] : rows;
  },

  remove(table, query) {
    return request('DELETE', '/' + table + '?' + query);
  },

  rpc(fn, args) {
    return request('POST', '/rpc/' + fn, args || {});
  }
};

// Cheap liveness probe used by the self-monitoring node and by startup checks.
async function ping() {
  const start = Date.now();
  const res = await fetch(config.supabaseUrl + '/rest/v1/settings?select=owner_id&limit=1', {
    headers: headers()
  });
  await res.text();
  return { ok: res.ok, status: res.status, latencyMs: Date.now() - start };
}

module.exports = { db, ping };
