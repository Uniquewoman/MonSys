// Thin PostgREST client for the Workers runtime — same shape as src/supabase.js
// (the Node version), just built from `env` per-request instead of a
// process-wide config loaded once at startup, since a Worker gets a fresh
// `env` on every invocation and has no persistent module state to cache it in.
export function createDb(env) {
  const clean = value => String(value || '').replace(/^﻿/, '').trim();
  const serviceKey = clean(env.SUPABASE_SERVICE_KEY);
  const base = clean(env.SUPABASE_URL).replace(/\/+$/, '') + '/rest/v1';

  function headers(extra) {
    return Object.assign(
      {
        apikey: serviceKey,
        Authorization: 'Bearer ' + serviceKey,
        'Content-Type': 'application/json'
      },
      extra || {}
    );
  }

  async function request(method, pathAndQuery, body, extraHeaders) {
    const res = await fetch(base + pathAndQuery, {
      method,
      headers: headers(extraHeaders),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error('Supabase ' + method + ' ' + pathAndQuery + ' failed (' + res.status + '): ' + text);
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (err) {
      return text;
    }
  }

  return {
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
}
