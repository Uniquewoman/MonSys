# MonSys

[![CI](https://github.com/Uniquewoman/MonSys/actions/workflows/ci.yml/badge.svg)](https://github.com/Uniquewoman/MonSys/actions/workflows/ci.yml)

Uptime monitoring with a chat assistant built into the dashboard.

Live: https://monsys.auniquedeveloper.com

I built this to keep an eye on my own sites and services from one place —
add a node, get pinged when it breaks, get a daily report of what happened.
It grew from there.

## What it does

Group your stuff into sites, add nodes under each one: a website, an API,
a database, a server, a network device, an LLM endpoint. Every node gets
checked on a real schedule — an HTTP request (classified by status code and
latency), a TCP port probe, or an ICMP ping if it doesn't have a port. If
something goes wrong you get told why — timeout, HTTP 503, connection
refused — not just "down." Alerts go out over Telegram, email, or any
webhook you point it at (Slack, Discord, n8n, whatever accepts a JSON POST).

Each account only sees its own stuff. Admins can add and remove things;
members get a read-only view with the actual URLs/hosts/ports stripped out,
so a teammate can check status without getting a map of your infrastructure.
Sign-up is open — no invite needed, the account starts empty.

## The chat assistant

There's a chat panel in the dashboard that can actually do things, not just
answer questions about them. It runs on an LLM with a handful of tools:

- `list_sites_and_nodes` / `get_node_history` — reads what you've got
- `add_node` — adds one if you give it enough detail
- `update_notification_settings` — flips alert channels/severities
- `set_reminder` — one-off reminders
- `get_today_report` / `get_usage` — pulls the day's report or your own token usage

Standard tool-call loop under the hood: model asks for a tool, server runs
it, result goes back, repeat until it's done. The system prompt keeps it on
MonSys only — ask it something unrelated and it says so and stops.
Conversations are threaded (each one has a title, you can rename or delete
them), and usage is metered per account against a monthly token cap.

Provider is whatever key is set in the environment — OpenAI, OpenRouter, or
Anthropic — so switching models is a config change, not a code change.

## n8n workflows

Four workflows sit outside the app and talk to it through a token-protected
endpoint that exposes the current state of everything. They ran on n8n
Cloud; that account is paused at the moment, so they're not live right now,
but the exported workflows are in the repos and import straight back into
any n8n instance. The first two have their own repos.

- **Multi-agent daily report** — [monsys-multi-agent-report](https://github.com/Uniquewoman/monsys-multi-agent-report).
  Four LLM agents write the report: a planner outlines it, a reviewer
  checks the outline and bounces it back if something's missing, a writer
  drafts it, and a second reviewer checks every number in the draft against
  the source data and rejects it if one was made up. Each stage gets three
  tries. All four read the same snapshot so they can't disagree about the
  numbers.
- **MCP server** — [monsys-mcp-server](https://github.com/Uniquewoman/monsys-mcp-server).
  Exposes MonSys over the Model Context Protocol with three tools: node
  health, recent incidents, today's report. Any MCP client can query it.
- **Watchdog** — runs hourly on n8n Cloud, which is deliberately not
  Cloudflare and not Supabase. If a node is down it emails the list. If
  MonSys itself doesn't answer, the error path sends a different email
  saying the platform is down. A monitor can't monitor itself, so this one
  lives outside.
- **Heartbeat** — MonSys posts "I'm alive" on a schedule to a webhook that
  logs the timestamp. If the heartbeats stop, that's the signal — even if
  nothing else fires.

## How it's deployed

Two backends, same frontend, same database.

**What's actually live right now:** plain Node/Express (`server.js`) on a
box behind a Cloudflare Tunnel. This is the version with the full check
set — TCP and real ICMP ping both work here.

**Also in the repo, not currently deployed:** the same backend ported to
Cloudflare Workers (`worker/`) — static assets off Cloudflare's edge, checks
run on a cron trigger, nothing to keep running yourself. TCP checks still
work there (`cloudflare:sockets`), but ICMP doesn't — Workers has no raw
sockets, so a ping node just reports that it's unsupported instead of
faking a result.

Both talk to the same Supabase Postgres project. The service-role key stays
server-side only (`.env` for Node, a Worker secret for Workers) — the
browser never sees it.

## Stack

- Frontend: vanilla JS, no framework
- Backend: Node/Express (live) or Cloudflare Workers (`worker/`, alternate)
- DB: Supabase/Postgres, shared by both
- Alerts: Telegram Bot API, Resend for email, generic webhooks
- AI: OpenAI/OpenRouter/Anthropic with tool calling; n8n for the agent workflows and the MCP server

## Running it locally

```bash
npm install
npm start
```

Opens on `http://127.0.0.1:5055`. Needs a `.env` with at least `SUPABASE_URL`
and `SUPABASE_SERVICE_KEY` — check `src/config.js` for the full list.
Telegram, email and the AI assistant are all optional; the rest works fine
without them.

The schema lives in Supabase and nothing here applies it for you — run the
files in `migrations/` in order, once, from the SQL Editor. They cover
multi-tenancy, email verification, the assistant's usage/conversation
tables, and login sessions.

## CI/CD

Two GitHub Actions workflows in `.github/workflows/`:

- **CI** (`ci.yml`) runs on every push to `main` and on every pull request:
  installs with `npm ci`, syntax-checks every JS file, runs the unit tests
  (`npm test`, Node's built-in test runner, no extra dependencies), and builds
  the Worker bundle with `wrangler deploy --dry-run` so a broken import fails
  the build before anything ships.
- **Deploy** (`deploy.yml`) runs only after CI passes on `main` (or by hand
  from the Actions tab) and deploys the Workers build to a separate
  `monsys-staging` Worker on workers.dev. Staging has no custom domain and no
  cron, so it never touches the live dashboard or sends duplicate alerts.

The deploy needs two repository secrets (Settings > Secrets and variables >
Actions): `CLOUDFLARE_API_TOKEN` (a token with the "Edit Cloudflare Workers"
template) and `CLOUDFLARE_ACCOUNT_ID`. Without them the deploy step is skipped
with a warning instead of failing.

Tests live in `test/`: the check classifier (status codes, latency
thresholds, expected statuses), password hashing and rate limiting for the
Node backend, and the Workers port's auth, config and helpers.

## Layout

```
server.js       Node entry point (the live deployment)
src/            Node backend — api, auth, store, agent, checker, telegram, email
worker/         same backend, ported for Cloudflare Workers
public/         frontend — dashboard + the chat widget
migrations/     SQL, run by hand against Supabase
wrangler.jsonc  Workers deploy config (plus a staging env)
test/           unit tests (node --test)
.github/        CI and deploy workflows
```

## Data

All in Supabase: sites, nodes, check history, events, daily reports,
settings, accounts (hashed passwords, obviously), assistant conversations,
sessions. Raw check history and old reports get trimmed automatically
rather than kept forever.
