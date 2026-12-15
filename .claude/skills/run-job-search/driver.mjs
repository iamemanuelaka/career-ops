#!/usr/bin/env node
// run-job-search driver — searches job offers for career-ops and queues the
// good ones in data/pipeline.md. Agent tooling, run from the repo root:
//
//   node .claude/skills/run-job-search/driver.mjs check            # setup + which boards this network can reach
//   node .claude/skills/run-job-search/driver.mjs api [scan args]  # zero-token API scan (scan.mjs), proxy-aware
//   node .claude/skills/run-job-search/driver.mjs queries          # enabled search_queries as JSON, for WebSearch
//   node .claude/skills/run-job-search/driver.mjs add hits.json [--dry-run]   # filter + dedup + queue WebSearch hits
//   node .claude/skills/run-job-search/driver.mjs pending          # list pending offers in data/pipeline.md
//   node .claude/skills/run-job-search/driver.mjs expire <url> [--note "deadline 21/08/2020"]  # move a dead offer to Processed
//
// `add` takes a JSON array of {url, title, company?, location?, source?}
// ("-" reads stdin). Hits are untrusted data: only url/title/company/location
// are kept, and nothing is ever submitted anywhere.
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import * as yaml from 'js-yaml';
import {
  PORTALS_PATH, PIPELINE_PATH,
  matchedTitleKeywords, loadSeenUrls, normalizeUrlForDedup,
  appendToPipeline, appendToScanHistory, atomicWriteFile,
} from '../../../scan.mjs';
import { withPipelineLock } from '../../../pipeline-lock.mjs';
import { localToday } from '../../../lib/local-today.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const behindProxy = Boolean(process.env.HTTPS_PROXY || process.env.https_proxy);

// Host each job_boards provider calls (probe target for `check`).
const BOARD_HOSTS = {
  senjob: 'https://senjob.com', remotive: 'https://remotive.com',
  himalayas: 'https://himalayas.app', jobicy: 'https://jobicy.com',
  workingnomads: 'https://www.workingnomads.com', greenhouse: 'https://boards-api.greenhouse.io',
  lever: 'https://api.lever.co', ashby: 'https://api.ashbyhq.com',
};

// URLs that WebSearch returns for these queries but that are NOT job offers.
const NOT_AN_OFFER = [
  [/linkedin\.com\/in\//i, 'linkedin-profile'],
  [/emploi\.ci\/recrutement-[a-z-]+-cv\//i, 'emploi.ci-candidate-cv'],
  [/\.(pdf|docx?)(\?|$)/i, 'document-not-posting'],
];

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const loadConfig = () => yaml.load(readFileSync(PORTALS_PATH, 'utf-8')) || {};
const out = (o) => console.log(JSON.stringify(o, null, 2));

async function probe(url) {
  // Through the agent proxy a blocked host answers CONNECT with 403; plain
  // fetch() ignores HTTPS_PROXY, so ask curl, which honours it.
  const r = spawnSync('curl', ['-s', '-o', '/dev/null', '-m', '10', '-w', '%{http_code}', url], { encoding: 'utf-8' });
  const code = Number(r.stdout) || 0;
  return code >= 200 && code < 500 && code !== 403 ? 'reachable' : `blocked (${code || r.status})`;
}

async function check() {
  const doc = spawnSync(process.execPath, ['doctor.mjs', '--json'], { cwd: ROOT, encoding: 'utf-8' });
  let doctor; try { doctor = JSON.parse(doc.stdout); } catch { doctor = { raw: doc.stdout.slice(0, 400) }; }
  const cfg = loadConfig();
  const boards = [];
  for (const b of cfg.job_boards || []) {
    if (b.enabled === false) continue;
    const host = BOARD_HOSTS[b.provider];
    boards.push({ name: b.name, provider: b.provider, status: host ? await probe(host) : 'unknown-host' });
  }
  out({
    portals: PORTALS_PATH, pipeline: PIPELINE_PATH,
    onboardingNeeded: doctor.onboardingNeeded, missing: doctor.missing, unpersonalized: doctor.unpersonalized,
    behindProxy, boards,
    searchQueries: (cfg.search_queries || []).filter((q) => q.enabled !== false).length,
    titleKeywords: (cfg.title_filter?.positive || []).length,
  });
}

function api(args) {
  const env = { ...process.env };
  if (behindProxy) env.CAREER_OPS_TRUST_PROXY_EGRESS = '1';
  const r = spawnSync(process.execPath, ['scan.mjs', '--quiet', ...args], { cwd: ROOT, env, stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

function queries() {
  out((loadConfig().search_queries || []).filter((q) => q.enabled !== false).map((q) => ({ name: q.name, query: q.query })));
}

async function add(file, dryRun) {
  const raw = file === '-' ? readFileSync(0, 'utf-8') : readFileSync(file, 'utf-8');
  const hits = JSON.parse(raw);
  if (!Array.isArray(hits)) throw new Error('add expects a JSON array');
  const tf = loadConfig().title_filter || {};
  const negatives = (tf.negative || []).map(fold);
  const { seen } = loadSeenUrls();
  const batch = new Set();
  const kept = []; const rejected = [];
  for (const h of hits) {
    const url = String(h.url || '').trim();
    const title = String(h.title || '').trim();
    const why = (r) => rejected.push({ url, title, reason: r });
    if (!/^https?:\/\//i.test(url) || !title) { why('missing-url-or-title'); continue; }
    const junk = NOT_AN_OFFER.find(([re]) => re.test(url));
    if (junk) { why(junk[1]); continue; }
    if (matchedTitleKeywords(title, tf).length === 0) { why('title-filter'); continue; }
    const neg = negatives.find((n) => fold(title).includes(n));
    if (neg) { why(`negative:${neg}`); continue; }
    const key = normalizeUrlForDedup(url);
    if (seen.has(key) || batch.has(key)) { why('already-seen'); continue; }
    batch.add(key);
    kept.push({
      url, title,
      company: String(h.company || '?').trim() || '?',
      location: typeof h.location === 'string' ? h.location : '',
      source: h.source || 'websearch',
    });
  }
  if (!dryRun && kept.length) {
    await appendToPipeline(kept);
    await appendToScanHistory(kept, localToday(), 'added');
  }
  out({ dryRun, added: kept.length, rejected: rejected.length, kept, rejectedDetail: rejected });
}

function pending() {
  if (!existsSync(PIPELINE_PATH)) return out([]);
  out(readFileSync(PIPELINE_PATH, 'utf-8').split('\n').filter((l) => l.startsWith('- [ ]')));
}

// Same shape modes/pipeline.md's liveness sweep writes for a dead posting.
async function expire(url, note) {
  const key = normalizeUrlForDedup(url);
  let moved = null;
  await withPipelineLock(PIPELINE_PATH, async () => {
    const lines = readFileSync(PIPELINE_PATH, 'utf-8').split('\n');
    const i = lines.findIndex((l) => l.startsWith('- [ ] ') && normalizeUrlForDedup(l.slice(6).split(' | ')[0].trim()) === key);
    if (i === -1) return;
    moved = `- [x] ~~${lines[i].slice(6)}~~ — posting expired (${note || 'websearch check'})`;
    lines.splice(i, 1);
    let p = lines.findIndex((l) => l.trim() === '## Processed');
    if (p === -1) { lines.push('', '## Processed', ''); p = lines.length - 2; }
    lines.splice(p + 2, 0, moved);
    atomicWriteFile(PIPELINE_PATH, lines.join('\n'));
  });
  out({ url, expired: Boolean(moved), line: moved });
  if (!moved) process.exit(1);
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'check') await check();
  else if (cmd === 'api') api(rest);
  else if (cmd === 'queries') queries();
  else if (cmd === 'add') await add(rest.find((a) => !a.startsWith('--')) || '-', rest.includes('--dry-run'));
  else if (cmd === 'pending') pending();
  else if (cmd === 'expire') { const n = rest.indexOf('--note'); await expire(rest[0], n === -1 ? '' : rest[n + 1]); }
  else { console.error('usage: driver.mjs check | api [args] | queries | add <hits.json|-> [--dry-run] | pending | expire <url> [--note txt]'); process.exit(2); }
} catch (e) { console.error(`driver error: ${e.message}`); process.exit(1); }
