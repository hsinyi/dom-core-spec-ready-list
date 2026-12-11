#!/usr/bin/env node
// Fetches open Bugzilla DOM Core bugs with WHATWG/W3C spec links,
// checks each GitHub PR/issue status, and writes index.html.
// Requires Node.js 18+ (built-in fetch).

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ── config ────────────────────────────────────────────────────────────────────

const COMPONENTS = [
  'DOM: Bindings (WebIDL)',
  'DOM: Copy & Paste and Drag & Drop',
  'DOM: Core & HTML',
  'DOM: Editor',
  'DOM: Events',
  'DOM: Forms',
  'DOM: Geolocation',
  'DOM: HTML Parser',
  'DOM: Navigation',
  'DOM: Selection',
  'DOM: Serializers',
  'DOM: UI Events & Focus Handling',
  'DOM: Window and Location',
  'XML',
  'XPConnect',
  'XSLT',
];

const BZ_BASE        = 'https://bugzilla.mozilla.org/rest/bug';
const GH_TOKEN       = process.env.GITHUB_TOKEN || '';
const GH_SPEC_RE     = /github\.com\/(?:whatwg|w3c)\//i;
const GH_LINK_RE     = /https?:\/\/github\.com\/(?:whatwg|w3c)\/[^\s<>"')]+\/(?:pull|issues?)\/\d+/gi;
const WPT_SYNC_RE   = /wptsync@mozilla\.bugs|wptsync@mozilla\.com/i;
const WPT_REPO_RE   = /github\.com\/web-platform-tests\//i;

const INCLUDE_FIELDS = [
  'id', 'summary', 'component', 'priority', 'severity',
  'keywords', 'see_also', 'url', 'creation_time', 'last_change_time',
  'assigned_to', 'status', 'type', 'bug_type',
  'cf_status_firefox_nightly',
].join(',');

// ── helpers ───────────────────────────────────────────────────────────────────

async function timedFetch(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...opts, signal: ctrl.signal });
    clearTimeout(timer);
    return resp;
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
}

async function runPool(items, concurrency, fn) {
  let i = 0;
  const worker = async () => { while (i < items.length) await fn(items[i++]); };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

function log(msg) { process.stdout.write(msg); }
function logln(msg = '') { console.log(msg); }

// ── bugzilla fetch ────────────────────────────────────────────────────────────

async function bzQuery(params, timeoutMs = 35000) {
  const resp = await timedFetch(`${BZ_BASE}?${params}`,
    { headers: { Accept: 'application/json' } }, timeoutMs);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  return data.bugs || [];
}

async function fetchBugs() {
  const n = COMPONENTS.length;

  logln('Phase 1 — see_also queries');
  let done = 0;
  const seeAlsoResults = await Promise.allSettled(
    COMPONENTS.map(async (component) => {
      const p = new URLSearchParams({
        product: 'Core', resolution: '---',
        f1: 'see_also', o1: 'anywordssubstr', v1: 'whatwg w3c/',
        include_fields: INCLUDE_FIELDS, limit: 500,
      });
      p.append('component', component);
      try {
        const r = await bzQuery(p);
        log(`\r  ${++done}/${n} done`);
        return r;
      } catch (e) {
        log(`\r  ${++done}/${n} done`);
        logln(`\n  [warn] see_also "${component}": ${e.message}`);
        return [];
      }
    })
  );
  logln();

  logln('Phase 1b — url (Related URL) field queries');
  done = 0;
  const urlFieldResults = await Promise.allSettled(
    COMPONENTS.map(async (component) => {
      const p = new URLSearchParams({
        product: 'Core', resolution: '---',
        f1: 'bug_file_loc', o1: 'anywordssubstr', v1: 'whatwg w3c/',
        include_fields: INCLUDE_FIELDS, limit: 500,
      });
      p.append('component', component);
      try {
        const r = await bzQuery(p);
        log(`\r  ${++done}/${n} done`);
        return r;
      } catch (e) {
        log(`\r  ${++done}/${n} done`);
        logln(`\n  [warn] url field "${component}": ${e.message}`);
        return [];
      }
    })
  );
  logln();

  logln('Phase 2 — longdesc (description + comments) queries');
  done = 0;
  const longdescResults = await Promise.allSettled(
    COMPONENTS.map(async (component) => {
      const p = new URLSearchParams({
        product: 'Core', resolution: '---',
        f1: 'longdesc', o1: 'anywordssubstr', v1: 'whatwg w3c/',
        include_fields: INCLUDE_FIELDS, limit: 1000,
      });
      p.append('component', component);
      try {
        const r = await bzQuery(p, 50000);
        log(`\r  ${++done}/${n} done`);
        return r;
      } catch (e) {
        log(`\r  ${++done}/${n} done`);
        logln(`\n  [warn] longdesc "${component}": ${e.message}`);
        return [];
      }
    })
  );
  logln();

  // Merge, deduplicating by id
  const seen = new Set();
  const bugs = [];
  for (const r of [...seeAlsoResults, ...urlFieldResults, ...longdescResults]) {
    for (const bug of (r.status === 'fulfilled' ? r.value : [])) {
      if (!seen.has(bug.id)) { seen.add(bug.id); bugs.push(bug); }
    }
  }
  return bugs;
}

async function fetchBugDescriptions(bugs) {
  logln(`Phase 3 — fetching descriptions for ${bugs.length} bugs without GitHub spec links`);
  let done = 0;
  await runPool(bugs, 8, async (bug) => {
    try {
      const resp = await timedFetch(
        `${BZ_BASE}/${bug.id}/comment?include_fields=count,text`,
        { headers: { Accept: 'application/json' } }, 15000
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const text = data.bugs?.[String(bug.id)]?.comments?.[0]?.text || '';
      const extracted = [...text.matchAll(new RegExp(GH_LINK_RE.source, 'gi'))].map(m => m[0]);
      if (extracted.length) {
        bug.see_also = [...new Set([...(bug.see_also || []), ...extracted])];
      }
    } catch (e) {
      logln(`\n  [warn] comment fetch bug ${bug.id}: ${e.message}`);
    }
    log(`\r  ${++done}/${bugs.length} done`);
  });
  logln();
}

// ── github check ──────────────────────────────────────────────────────────────

const ghCache = new Map();
let rateLimited = false;

async function checkGhLink(url) {
  if (ghCache.has(url)) return ghCache.get(url);
  if (rateLimited) return { status: 'rate-limited', title: '', closedAt: '' };

  const m = url.match(/github\.com\/([^/]+\/[^/]+)\/(pull|issues?)\/(\d+)/i);
  if (!m) return { status: 'none', title: '', closedAt: '' };

  const [, repo, type, num] = m;
  const isPr = type.startsWith('pull');
  const endpoint = `https://api.github.com/repos/${repo}/${isPr ? 'pulls' : 'issues'}/${num}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'dom-spec-gap-tracker',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (GH_TOKEN) headers['Authorization'] = `Bearer ${GH_TOKEN}`;

  try {
    const resp = await timedFetch(endpoint, { headers }, 12000);
    if (resp.status === 403 || resp.status === 429) {
      logln('\n  [warn] GitHub rate limit hit');
      rateLimited = true;
      return cache(url, { status: 'rate-limited', title: '', closedAt: '' });
    }
    if (!resp.ok) return cache(url, { status: 'error', title: '', closedAt: '' });
    const d = await resp.json();
    const status = isPr
      ? (d.merged ? 'merged' : d.state === 'closed' ? 'pr-closed' : 'open')
      : (d.state === 'closed' ? 'closed' : 'open');
    const closedAt = isPr ? (d.merged_at || d.closed_at || '') : (d.closed_at || '');
    const updatedAt = d.updated_at || '';
    const labels = !isPr ? (d.labels || []).map(l => l.name) : [];
    const implementerShipped = labels.some(l => /implementer.?shipped/i.test(l));
    return cache(url, { status, title: d.title || '', closedAt, updatedAt, implementerShipped });
  } catch (e) {
    return cache(url, { status: 'error', title: '' });
  }
}

function cache(url, val) { ghCache.set(url, val); return val; }

function rankStatus(s) {
  return { merged: 4, 'pr-closed': 3, closed: 3, open: 2, 'rate-limited': 1, error: 1, none: 0 }[s] ?? 0;
}

function extractGhLinks(seeAlso = []) {
  const links = [];
  for (const url of seeAlso) {
    if (!url.includes('whatwg') && !url.includes('w3c/')) continue;
    if (WPT_REPO_RE.test(url)) continue;
    const m = url.match(/github\.com\/([^/]+\/[^/]+)\/(pull|issues?)\/(\d+)/i);
    if (m) links.push({ url, repo: m[1], type: m[2].startsWith('pull') ? 'pull' : 'issue', number: +m[3] });
  }
  return links;
}

// ── html generation ───────────────────────────────────────────────────────────

function generateHtml(bugs, updatedAt) {
  const payload = JSON.stringify(bugs.map(b => ({
    id: b.id,
    summary: b.summary,
    component: b.component,
    priority: b.priority || '--',
    severity: b.severity || '--',
    type: b.type || b.bug_type || '',
    assigned_to: b.assigned_to || '',
    creation_time: b.creation_time || '',
    last_change_time: b.last_change_time || '',
    _specStatus: b._specStatus,
    _specTitle: b._specTitle,
    _specUrl: b._specUrl,
    _specClosedAt: b._specClosedAt || '',
    _specUpdatedAt: b._specUpdatedAt || '',
    _firefoxNightly: b._firefoxNightly || '',
    _implementerShipped: b._implementerShipped || false,
    _standardsPosition: b._standardsPosition || '',
    _standardsPositionUrl: b._standardsPositionUrl || '',
    keywords: Array.isArray(b.keywords) ? b.keywords : [],
  }))).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

  return `<!DOCTYPE html>
<html lang="en" data-theme="">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>DOM Core Spec Gap Tracker</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=Inter:wght@400;500;600&display=swap">
<style>
:root{--bg:#F0F4FA;--surface:#FFFFFF;--surface-alt:#F7F9FD;--border:#C8D4E8;--border-light:#DDE6F5;--text:#1A2540;--text-muted:#5C6E90;--text-faint:#8FA0C0;--accent:#D94F18;--accent-dim:#FFF0EB;--merged-fg:#1B7A3E;--merged-bg:#E6F7EC;--merged-bar:#2EAD5E;--closed-fg:#1B5E8A;--closed-bg:#E6F0FA;--closed-bar:#3B9FDE;--open-fg:#8B5900;--open-bg:#FFF7E0;--open-bar:#F5C518;--none-fg:#5C6E90;--none-bg:#EEF2FA;--none-bar:#B0BDD8;--font-body:'Inter',system-ui,sans-serif;--font-mono:'IBM Plex Mono','Menlo','Consolas',monospace;--radius:6px;--row-h:52px}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#080C18;--surface:#0D1425;--surface-alt:#111A30;--border:#1E2D4A;--border-light:#182038;--text:#C8D8F5;--text-muted:#6070A0;--text-faint:#3A4870;--accent:#FF7139;--accent-dim:#2A1408;--merged-fg:#3DBD62;--merged-bg:#071A10;--merged-bar:#2EAD5E;--closed-fg:#5BA8E0;--closed-bg:#071525;--closed-bar:#3B9FDE;--open-fg:#D4A017;--open-bg:#1C1200;--open-bar:#C49010;--none-fg:#6070A0;--none-bg:#0E1628;--none-bar:#2A3555}}
:root[data-theme="dark"]{--bg:#080C18;--surface:#0D1425;--surface-alt:#111A30;--border:#1E2D4A;--border-light:#182038;--text:#C8D8F5;--text-muted:#6070A0;--text-faint:#3A4870;--accent:#FF7139;--accent-dim:#2A1408;--merged-fg:#3DBD62;--merged-bg:#071A10;--merged-bar:#2EAD5E;--closed-fg:#5BA8E0;--closed-bg:#071525;--closed-bar:#3B9FDE;--open-fg:#D4A017;--open-bg:#1C1200;--open-bar:#C49010;--none-fg:#6070A0;--none-bg:#0E1628;--none-bar:#2A3555}
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
body{font-family:var(--font-body);font-size:14px;line-height:1.5;background:var(--bg);color:var(--text);min-height:100vh}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.page-header{background:var(--surface);border-bottom:1px solid var(--border);padding:20px 28px 16px;display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap}
.header-left{display:flex;flex-direction:column;gap:4px}
.wordmark{font-family:var(--font-mono);font-size:11px;font-weight:500;letter-spacing:.12em;text-transform:uppercase;color:var(--accent)}
.page-title{font-family:var(--font-mono);font-size:22px;font-weight:600;color:var(--text);letter-spacing:-.02em}
.page-subtitle{font-size:13px;color:var(--text-muted);margin-top:2px;max-width:560px}
.header-actions{display:flex;align-items:center;gap:10px;flex-shrink:0;margin-top:4px}
.btn{font-family:var(--font-body);font-size:13px;font-weight:500;padding:7px 14px;border-radius:var(--radius);border:1px solid var(--border);background:var(--surface);color:var(--text);cursor:pointer;transition:background .1s,border-color .1s}
.btn:hover{background:var(--surface-alt);border-color:var(--text-faint)}
.stats-bar{background:var(--surface);border-bottom:1px solid var(--border);padding:10px 28px;display:flex;align-items:center;gap:24px;flex-wrap:wrap}
.stat{display:flex;align-items:baseline;gap:5px}
.stat-num{font-family:var(--font-mono);font-size:18px;font-weight:600;color:var(--text);font-variant-numeric:tabular-nums}
.stat-label{font-size:12px;color:var(--text-muted)}
.stat-dot{width:8px;height:8px;border-radius:50%;display:inline-block;margin-right:4px}
.stat-dot.merged{background:var(--merged-bar)}.stat-dot.closed{background:var(--closed-bar)}.stat-dot.open{background:var(--open-bar)}
.stats-divider{width:1px;height:20px;background:var(--border)}
.freshness{font-size:11px;color:var(--text-faint);font-family:var(--font-mono);margin-left:auto}
.filter-bar{position:sticky;top:0;z-index:10;background:var(--surface-alt);border-bottom:1px solid var(--border);padding:10px 28px;display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.filter-group{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.filter-label{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--text-faint);white-space:nowrap}
.chip{font-size:12px;font-weight:500;padding:3px 10px;border-radius:100px;border:1px solid var(--border);background:var(--surface);color:var(--text-muted);cursor:pointer;transition:all .1s;white-space:nowrap}
.chip:hover{border-color:var(--text-muted);color:var(--text)}
.chip.active{background:var(--text);color:var(--bg);border-color:var(--text)}
.chip.spec-merged.active{background:var(--merged-bar);border-color:var(--merged-bar);color:#fff}
.chip.spec-closed.active{background:var(--closed-bar);border-color:var(--closed-bar);color:#fff}
.chip.spec-open.active{background:var(--open-bar);border-color:var(--open-bar);color:var(--text)}
.filter-sep{width:1px;height:18px;background:var(--border)}
.since-select{font-family:var(--font-body);font-size:12px;font-weight:500;padding:3px 24px 3px 8px;border-radius:100px;border:1px solid var(--border);background:var(--surface);color:var(--text-muted);cursor:pointer;appearance:none;-webkit-appearance:none;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' stroke='%238FA0C0' stroke-width='1.5' fill='none' stroke-linecap='round'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 8px center}
.table-wrap{overflow-x:auto;scrollbar-width:auto;scrollbar-color:var(--text-muted) var(--border-light)}
.table-wrap::-webkit-scrollbar{height:10px}.table-wrap::-webkit-scrollbar-track{background:var(--border-light)}.table-wrap::-webkit-scrollbar-thumb{background:var(--text-muted);border-radius:5px;border:2px solid var(--border-light)}
table{width:100%;border-collapse:collapse;table-layout:fixed}
thead{position:sticky;top:48px;z-index:5;background:var(--surface-alt)}
th{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--text-faint);padding:8px 12px;text-align:left;border-bottom:1px solid var(--border);white-space:nowrap}
th.sortable{cursor:pointer;user-select:none}th.sortable:hover{color:var(--text-muted)}
th .sort-indicator{margin-left:4px;opacity:.5}
col.col-status{width:5px}col.col-id{width:140px}col.col-summary{width:auto}col.col-comp{width:140px}col.col-spec{width:140px}col.col-specdate{width:82px}col.col-pri{width:56px}col.col-updated{width:90px}
td{padding:8px 12px;height:var(--row-h);vertical-align:middle;border-bottom:1px solid var(--border-light);color:var(--text)}
td.status-bar{padding:0;width:5px}
/* sticky left columns so bug ID stays visible while scrolling right */
td.td-pin,th.th-pin{position:sticky;left:0;z-index:2}
td.td-id,th.th-id{position:sticky;left:5px;z-index:2;background:inherit}
thead th.th-pin,thead th.th-id{z-index:6;background:var(--surface-alt)}
.status-stripe{display:block;width:4px;height:var(--row-h)}
tr.status-merged .status-stripe{background:var(--merged-bar)}
tr.status-closed .status-stripe{background:var(--closed-bar)}
tr.status-open   .status-stripe{background:var(--open-bar)}
tr.status-none   .status-stripe{background:var(--none-bar)}
tr:hover td{background:var(--surface-alt)}
tr:nth-child(even) td{background:color-mix(in srgb,var(--surface-alt) 40%,transparent)}
tr:nth-child(even):hover td{background:var(--surface-alt)}
.bug-id{font-family:var(--font-mono);font-size:12px;font-weight:500;color:var(--accent)}
.summary-cell{max-width:0;overflow:hidden}
.summary-inner{overflow:hidden}
.summary-inner a{color:var(--text);font-weight:500}.summary-inner a:hover{color:var(--accent);text-decoration:underline}
.label-tag{display:inline-block;font-size:10px;font-weight:500;padding:1px 7px;border-radius:100px;margin-top:4px;background:var(--surface-alt);border:1px solid var(--border);color:var(--text-muted);cursor:pointer;user-select:none}
.label-tag:hover,.label-tag.active{border-color:var(--accent);color:var(--accent);background:var(--accent-dim)}
.comp-badge{font-size:11px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:block;max-width:100%}
.spec-badge{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;padding:3px 8px;border-radius:4px;white-space:nowrap;letter-spacing:.02em}
.spec-badge a{color:inherit}.spec-badge a:hover{text-decoration:underline}
.spec-merged{color:var(--merged-fg);background:var(--merged-bg)}
.spec-closed{color:var(--closed-fg);background:var(--closed-bg)}
.spec-open{color:var(--open-fg);background:var(--open-bg)}
.spec-none{color:var(--none-fg);background:var(--none-bg)}
.shipped-badge{display:inline-block;font-size:10px;font-weight:600;padding:1px 5px;border-radius:3px;background:#6c3;color:#fff;margin-left:5px;vertical-align:middle;letter-spacing:.03em}
.type-badge{font-size:11px;font-weight:500;padding:2px 7px;border-radius:4px;border:1px solid var(--border);color:var(--text-muted);white-space:nowrap}
.type-badge.enhancement{color:var(--closed-fg);border-color:var(--closed-bar);background:var(--closed-bg)}
.pri-cell{font-family:var(--font-mono);font-size:12px;color:var(--text-muted);font-variant-numeric:tabular-nums}
.pri-cell.p1{color:var(--accent);font-weight:600}.pri-cell.p2{color:var(--open-fg)}
.date-cell{font-family:var(--font-mono);font-size:11px;color:var(--text-muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.date-cell .activity{display:block;font-size:10px;color:var(--accent);opacity:.85}
.grab-badge{display:inline-block;font-size:10px;font-weight:600;padding:1px 5px;border-radius:3px;margin-left:5px;vertical-align:middle;letter-spacing:.03em}
.grab-badge.gfb{background:#9333ea;color:#fff}
.grab-badge.gsb{background:#2563eb;color:#fff}
.grab-badge.feature{background:#0d9488;color:#fff}
.grab-badge.webcompat{background:#dc2626;color:#fff}
col.col-note{width:40px}
.note-btn{background:none;border:none;cursor:pointer;padding:4px;border-radius:4px;color:var(--text-faint);font-size:14px;line-height:1;display:flex;align-items:center;justify-content:center;margin:auto}
.note-btn:hover,.note-btn:focus{color:var(--accent);background:var(--accent-dim);outline:none}
.note-btn.has-note{color:var(--accent)}
.note-popup{position:fixed;z-index:200;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:0 4px 24px rgba(0,0,0,.2);padding:16px;width:360px;top:50%;left:50%;transform:translate(-50%,-50%)}
.note-popup h4{font-size:12px;font-weight:600;color:var(--text-muted);margin-bottom:4px}
.note-bug-title{font-size:11px;color:var(--text-faint);margin-bottom:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.note-field-label{display:block;font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--text-muted);margin:10px 0 4px}
.note-popup input[type=text],.note-popup select{width:100%;font-family:var(--font-body);font-size:13px;border:1px solid var(--border);border-radius:4px;padding:5px 8px;background:var(--surface-alt);color:var(--text);outline:none;box-sizing:border-box}
.note-popup input[type=text]:focus,.note-popup select:focus{border-color:var(--accent)}
.note-popup textarea{width:100%;min-height:70px;font-family:var(--font-body);font-size:13px;border:1px solid var(--border);border-radius:4px;padding:6px 8px;background:var(--surface-alt);color:var(--text);resize:vertical;outline:none;box-sizing:border-box}
.note-popup textarea:focus{border-color:var(--accent)}
.note-popup-footer{display:flex;gap:6px;margin-top:8px;justify-content:flex-end}
.note-overlay{position:fixed;inset:0;z-index:199}
.empty-msg{padding:60px 28px;text-align:center;color:var(--text-muted)}
.page-footer{padding:16px 28px;border-top:1px solid var(--border);font-size:12px;color:var(--text-faint)}
.page-footer a{color:var(--text-muted)}.page-footer a:hover{color:var(--accent)}
/* tabs */
.tab-bar{background:var(--surface);border-bottom:2px solid var(--border);padding:0 28px;display:flex;gap:0}
.tab-btn{font-family:var(--font-body);font-size:13px;font-weight:500;padding:10px 18px;border:none;border-bottom:2px solid transparent;background:none;color:var(--text-muted);cursor:pointer;transition:all .15s;margin-bottom:-2px}
.tab-btn:hover{color:var(--text)}.tab-btn.active{color:var(--accent);border-bottom-color:var(--accent)}
.tab-panel{display:none}.tab-panel.active{display:block}
/* ready tab */
.ready-groups{padding:20px 28px;display:flex;flex-direction:column;gap:28px}
.ready-group-header{display:flex;align-items:center;gap:8px;margin-bottom:12px;cursor:default}
.ready-group-dot{width:9px;height:9px;border-radius:50%;flex-shrink:0}
.ready-group-title{font-family:var(--font-mono);font-size:13px;font-weight:600;letter-spacing:.03em;color:var(--text)}
.ready-group-count{font-size:11px;color:var(--text-faint);font-family:var(--font-mono)}
.ready-group-toggle{font-size:11px;color:var(--text-faint);margin-left:auto;cursor:pointer;user-select:none}
.ready-group.collapsed .ready-cards{display:none}
.ready-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:12px}
.ready-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:12px 14px;display:flex;flex-direction:column;gap:7px;transition:border-color .15s,box-shadow .15s}
.ready-card:hover{border-color:var(--accent);box-shadow:0 2px 8px rgba(0,0,0,.08)}
.ready-card-top{display:flex;align-items:center;gap:5px}
.ready-card-id{font-family:var(--font-mono);font-size:12px;font-weight:500;color:var(--accent)}
.ready-card-summary{font-size:13px;font-weight:500;color:var(--text);line-height:1.4}
.ready-card-summary a{color:inherit}.ready-card-summary a:hover{color:var(--accent);text-decoration:underline}
.ready-card-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
/* standards position badges */
.sp-badge{font-size:10px;font-weight:600;padding:1px 6px;border-radius:3px;text-decoration:none;white-space:nowrap}
.sp-positive{background:#e6f7ec;color:#1b7a3e}.sp-negative{background:#fde8e8;color:#8b1a1a}
.sp-neutral{background:#fff7e0;color:#8b5900}.sp-open{background:var(--surface-alt);color:var(--text-faint);border:1px solid var(--border)}
/* status badges (in planning / in progress) */
.status-badge{display:inline-block;font-size:10px;font-weight:600;padding:1px 5px;border-radius:3px;margin-left:5px;vertical-align:middle;letter-spacing:.03em}
.status-badge.planning{background:var(--border);color:var(--text-muted)}
.status-badge.progress{background:#16a34a;color:#fff}
@media(max-width:640px){.page-header{padding:16px}.stats-bar,.filter-bar{padding:10px 16px}.filter-sep,.stats-divider{display:none}th,td{padding:0 8px}col.col-comp{width:120px}col.col-type,col.col-updated,col.col-specdate{display:none}}
</style>
</head>
<body>
<header class="page-header">
  <div class="header-left">
    <span class="wordmark">Firefox DOM Core</span>
    <h1 class="page-title">Spec Gap Tracker</h1>
    <p class="page-subtitle">Open bugs where a WHATWG or W3C spec PR/issue has merged or closed, but Firefox hasn't shipped the feature yet.</p>
  </div>
  <div class="header-actions">
    <button class="btn" id="themeBtn" title="Toggle theme">◑</button>
    <button class="btn" id="exportBtn">Export CSV</button>
  </div>
</header>

<div class="stats-bar">
  <div class="stat"><span class="stat-num" id="statTotal">—</span><span class="stat-label">bugs</span></div>
  <div class="stats-divider"></div>
  <div class="stat"><span class="stat-dot merged"></span><span class="stat-num" id="statMerged" style="color:var(--merged-fg)">—</span><span class="stat-label">spec merged</span></div>
  <div class="stat"><span class="stat-dot closed"></span><span class="stat-num" id="statClosed" style="color:var(--closed-fg)">—</span><span class="stat-label">spec closed</span></div>
  <div class="stat"><span class="stat-dot open"></span><span class="stat-num" id="statOpen" style="color:var(--open-fg)">—</span><span class="stat-label">spec still open</span></div>
  <span class="freshness" id="freshnessLabel"></span>
</div>

<div class="filter-bar">
  <div class="filter-group">
    <span class="filter-label">Spec</span>
    <button class="chip spec-merged active" data-spec="merged">Spec merged</button>
    <button class="chip spec-closed active" data-spec="closed">Spec closed</button>
    <button class="chip spec-open active" data-spec="open">Spec open</button>
    <button class="chip active" data-spec="none">Unverified</button>
  </div>
  <div class="filter-sep"></div>
  <div class="filter-group">
    <span class="filter-label">Firefox</span>
    <button class="chip active" id="hideShippedBtn">Hide shipped in Nightly</button>
  </div>
  <div class="filter-sep"></div>
  <div class="filter-group">
    <span class="filter-label">Contributor</span>
    <button class="chip" id="grabFilterBtn">Up for grabs</button>
    <button class="chip" id="notesFilterBtn">With notes</button>
  </div>
  <div class="filter-sep" id="labelFilterSep" hidden></div>
  <div class="filter-group" id="labelFilterGroup" hidden>
    <span class="filter-label">Label</span>
    <span id="activeLabelChip" class="label-tag active"></span>
    <button class="chip" id="clearLabelBtn" style="font-size:11px">✕ All</button>
  </div>
  <div class="filter-sep"></div>
  <div class="filter-group" id="compFilterGroup">
    <span class="filter-label">Component</span>
    <button class="chip active" data-comp="all">All</button>
  </div>
  <div class="filter-sep"></div>
  <div class="filter-group">
    <span class="filter-label">Created since</span>
    <select id="sinceSelect" class="since-select">
      <option value="">Any date</option>
      <option value="2022-01-01">2022+</option>
      <option value="2020-01-01">2020+</option>
      <option value="2019-01-01">2019+</option>
      <option value="2017-01-01">2017+</option>
      <option value="2015-01-01">2015+</option>
    </select>
  </div>
</div>

<main>
  <div class="table-wrap">
    <table id="bugTable">
      <colgroup>
        <col class="col-status"><col class="col-id"><col class="col-summary">
        <col class="col-comp"><col class="col-spec"><col class="col-specdate">
        <col class="col-pri"><col class="col-updated"><col class="col-note">
      </colgroup>
      <thead>
        <tr>
          <th class="th-pin"></th>
          <th class="th-id sortable" data-col="id">Bug <span class="sort-indicator"></span></th>
          <th>Summary</th>
          <th class="sortable" data-col="component">Component <span class="sort-indicator"></span></th>
          <th class="sortable" data-col="_specStatus">Spec status <span class="sort-indicator"></span></th>
          <th class="sortable" data-col="_specClosedAt">Spec date <span class="sort-indicator"></span></th>
          <th class="sortable" data-col="priority">Pri <span class="sort-indicator"></span></th>
          <th class="sortable" data-col="last_change_time">Updated <span class="sort-indicator"></span></th>
          <th title="Private notes (stored in your browser)">Notes</th>
        </tr>
      </thead>
      <tbody id="bugBody"></tbody>
    </table>
    <div class="empty-msg" id="emptyMsg" hidden>No bugs match the current filters.</div>
  </div>
</main>

<footer class="page-footer">
  Updated ${updatedAt} · Data from <a href="https://bugzilla.mozilla.org" target="_blank">Bugzilla</a> and GitHub · Refreshed nightly via GitHub Actions
</footer>

<script>
window.onerror = function(msg, src, line, col, err) {
  var div = document.createElement('div');
  div.style.cssText = 'background:#c00;color:#fff;padding:8px 16px;font-family:monospace;font-size:12px;position:fixed;top:0;left:0;right:0;z-index:9999;white-space:pre-wrap';
  div.textContent = '[Error] ' + msg + ' (line ' + line + ')' + (err && err.stack ? '\\n' + err.stack : '');
  document.body ? document.body.insertAdjacentElement('afterbegin', div) : document.documentElement.appendChild(div);
};
const BUGS = ${payload};
const UPDATED_AT = ${JSON.stringify(updatedAt)};

// ── state ──
const activeSpec = new Set(['merged','closed','pr-closed','open','none']);
let activeComp = 'all';
let activeSince = '';
let hideShipped = true;
let showGrabOnly = false;
let showNotesOnly = false;
let activeLabel = '';
let sortCol = '_specStatus';
let sortDir = -1; // -1 = desc (best first)

// ── spec helpers ──
const STATUS_RANK = {merged:4,'pr-closed':3,closed:3,open:2,error:1,'rate-limited':1,none:0};
function specClass(b) {
  const s = b._specStatus;
  if (s === 'merged') return 'merged';
  if (s === 'closed' || s === 'pr-closed') return 'closed';
  if (s === 'open') return 'open';
  return 'none';
}
function specBadge(b) {
  const s = b._specStatus, cls = specClass(b);
  const labels = {merged:'✓ Merged','pr-closed':'PR closed',closed:'Issue closed',open:'Open',none:'—',error:'?','rate-limited':'?'};
  const label = labels[s] || '—';
  if (b._specUrl) return \`<span class="spec-badge spec-\${cls}"><a href="\${b._specUrl}" target="_blank" rel="noopener">\${label}</a></span>\`;
  return \`<span class="spec-badge spec-\${cls}">\${label}</span>\`;
}
const SHIPPED_VALUES = new Set(['fixed','verified','verified fixed']);
function isShippedNightly(b) { return SHIPPED_VALUES.has((b._firefoxNightly||'').toLowerCase()); }
function shippedBadge(b) {
  if (!isShippedNightly(b)) return '';
  return \`<span class="shipped-badge" title="cf_status_firefox_nightly: \${esc(b._firefoxNightly)}">Nightly ✓</span>\`;
}
function typeBadge(b) {
  const t = (b.type || '').toLowerCase();
  const isEnh = t.includes('enhancement') || t.includes('task');
  return \`<span class="type-badge\${isEnh?' enhancement':''}">\${b.type||'—'}</span>\`;
}
function priClass(p) { if(p==='P1')return 'p1'; if(p==='P2')return 'p2'; return ''; }

// ── label (grouping) & grab override storage ──
function labelKey(id) { return 'bugLabel_' + id; }
function getLabel(id) { try { return localStorage.getItem(labelKey(id)) || ''; } catch(e) { return ''; } }
function setLabel(id, v) { try { if (v) localStorage.setItem(labelKey(id), v); else localStorage.removeItem(labelKey(id)); } catch(e) {} }
function grabOverrideKey(id) { return 'bugGrab_' + id; }
function getGrabOverride(id) { try { return localStorage.getItem(grabOverrideKey(id)) || ''; } catch(e) { return ''; } }
function setGrabOverride(id, v) { try { if (v) localStorage.setItem(grabOverrideKey(id), v); else localStorage.removeItem(grabOverrideKey(id)); } catch(e) {} }
function inPlanningKey(id) { return 'bugPlan_' + id; }
function getInPlanning(id) { try { return localStorage.getItem(inPlanningKey(id)) === '1'; } catch(e) { return false; } }
function setInPlanning(id, v) { try { if (v) localStorage.setItem(inPlanningKey(id), '1'); else localStorage.removeItem(inPlanningKey(id)); } catch(e) {} }

// ── assignment staleness ──
const STALE_MS = 6 * 30 * 24 * 60 * 60 * 1000; // 6 months
function isEffectivelyUnassigned(b) {
  if (!b.assigned_to || /nobody@/.test(b.assigned_to)) return true;
  if (!b.last_change_time) return false;
  return Date.now() - new Date(b.last_change_time).getTime() > STALE_MS;
}
function assignedButStale(b) {
  if (!b.assigned_to || /nobody@/.test(b.assigned_to)) return false;
  return isEffectivelyUnassigned(b);
}

// ── progress / planning status ──
function isInProgress(b) {
  if (!b.assigned_to || /nobody@/.test(b.assigned_to)) return false;
  return !isEffectivelyUnassigned(b); // assigned AND recently active
}
// Returns 'planning' | 'progress' | ''
function workStatus(b) {
  if (getInPlanning(b.id)) return 'planning';
  if (isInProgress(b)) return 'progress';
  return '';
}
function statusBadge(b) {
  const s = workStatus(b);
  if (s === 'planning') return \`<span class="status-badge planning" title="In Planning — not yet open for external contributors">In Planning</span>\`;
  if (s === 'progress') return \`<span class="status-badge progress" title="In Progress — assigned to \${esc(b.assigned_to)} with recent activity">In Progress</span>\`;
  return '';
}

// ── grab detection ──
// Returns: 'gfb' | 'gsb' | 'feature' | 'webcompat' | 'manual' | ''
// gsb = good second bug (defect type — tweaking existing behavior per spec)
// feature = new feature (enhancement/task type — building something new)
// webcompat = implementer shipped by others; we haven't
function grabKind(b) {
  if (workStatus(b)) return ''; // planning or in-progress suppress grab
  if (getGrabOverride(b.id) === 'no') return ''; // manually suppressed
  if (getLabel(b.id) === 'good-second-bug') return 'gsb';
  const kw = b.keywords || [];
  if (kw.includes('good-first-bug')) return 'gfb';
  if (kw.includes('good-second-bug')) return 'gsb';
  const specDone = ['merged','closed','pr-closed'].includes(b._specStatus);
  const unassigned = isEffectivelyUnassigned(b);
  if (b._implementerShipped && unassigned) return 'webcompat';
  if (specDone && unassigned) {
    const t = (b.type || '').toLowerCase();
    return (t.includes('enhancement') || t.includes('task')) ? 'feature' : 'gsb';
  }
  return '';
}
function grabBadge(b) {
  const g = grabKind(b);
  if (g === 'gfb')      return \`<span class="grab-badge gfb"      title="Good first bug (Bugzilla keyword)">Good first bug</span>\`;
  if (g === 'gsb')      return \`<span class="grab-badge gsb"      title="Good second bug — spec compliance tweak, adjusting existing behavior">Good 2nd bug</span>\`;
  if (g === 'feature')  return \`<span class="grab-badge feature"  title="New feature — spec done, needs implementing from scratch">New feature</span>\`;
  if (g === 'webcompat')return \`<span class="grab-badge webcompat"title="Potential webcompat win — other browsers shipped this, we haven't">Webcompat win</span>\`;
  return '';
}

// ── standards position badge ──
function spBadge(b) {
  const p = b._standardsPosition;
  const u = b._standardsPositionUrl;
  if (!u) return '';
  const cfg = {
    positive: ['sp-positive', 'SP ✓', 'Standards Position: Positive'],
    neutral:  ['sp-neutral',  'SP ~', 'Standards Position: Neutral'],
    negative: ['sp-negative', 'SP ✗', 'Standards Position: Negative'],
    defer:    ['sp-open',     'SP defer', 'Standards Position: Defer'],
    open:     ['sp-open',     'SP open', 'Standards Position: Open (pending)'],
  }[p] || ['sp-open', 'SP ?', 'Standards Position: unknown'];
  return \`<a href="\${u}" target="_blank" rel="noopener" class="sp-badge \${cfg[0]}" title="\${cfg[2]}">\${cfg[1]}</a>\`;
}

// ── spec date cell (closed + recent activity) ──
function specDateCell(b) {
  const closed = b._specClosedAt ? b._specClosedAt.slice(0,10) : '';
  if (!closed) return '';
  const updated = b._specUpdatedAt ? b._specUpdatedAt.slice(0,10) : '';
  const shippedTip = b._implementerShipped
    ? (assignedButStale(b)
        ? \`Other browsers shipped; assigned to \${esc(b.assigned_to)} but no activity for 6+ months — effectively open\`
        : \`Other browsers shipped this — potential webcompat win\`)
    : '';
  const shipped = b._implementerShipped && isEffectivelyUnassigned(b) ? \`<span class="activity" title="\${shippedTip}">⚑ impl. shipped</span>\` : '';
  const showActivity = updated && updated > closed;
  if (!showActivity) return closed + shipped;
  const closedYear = closed.slice(0,4), updatedYear = updated.slice(0,4);
  const stale = Number(updatedYear) - Number(closedYear) >= 1;
  if (!stale) return closed + shipped;
  return \`\${closed}<span class="activity" title="GitHub issue last active \${updated} — may reflect recent real-world impact">↻ \${updated}</span>\${shipped}\`;
}

// ── notes (localStorage) ──
function noteKey(id) { return 'bugNote_' + id; }
function getNote(id) { try { return localStorage.getItem(noteKey(id)) || ''; } catch(e) { return ''; } }
function setNote(id, text) { try { if (text) localStorage.setItem(noteKey(id), text); else localStorage.removeItem(noteKey(id)); } catch(e) {} }

function updateLabelFilterUI() {
  const sep = document.getElementById('labelFilterSep');
  const grp = document.getElementById('labelFilterGroup');
  const chip = document.getElementById('activeLabelChip');
  if (activeLabel) {
    sep.hidden = false;
    grp.hidden = false;
    chip.textContent = activeLabel;
  } else {
    sep.hidden = true;
    grp.hidden = true;
  }
}

let notePopupBugId = null;
function openNotePopup(bugId, summary) {
  closeNotePopup();
  notePopupBugId = bugId;
  const overlay = document.createElement('div');
  overlay.className = 'note-overlay';
  overlay.id = 'noteOverlay';
  overlay.onclick = closeNotePopup;
  const popup = document.createElement('div');
  popup.className = 'note-popup';
  popup.id = 'notePopup';
  popup.innerHTML = \`<h4>Note — Bug \${bugId}</h4>
<div class="note-bug-title">\${esc(summary)}</div>
<label class="note-field-label" for="labelInput">Label (group)</label>
<input type="text" id="labelInput" placeholder="e.g. HTML Patching" value="\${esc(getLabel(bugId))}">
<label class="note-field-label" for="inPlanningSelect">Planning status</label>
<select id="inPlanningSelect">
  <option value="">Available / auto-detected</option>
  <option value="1">In Planning (hide from ready list)</option>
</select>
<label class="note-field-label" for="grabOverrideSelect">Override ready list</label>
<select id="grabOverrideSelect">
  <option value="">Auto</option>
  <option value="no">Exclude (not ready despite appearances)</option>
</select>
<label class="note-field-label" for="noteText">Note</label>
<textarea id="noteText" placeholder="Add your note here…">\${esc(getNote(bugId))}</textarea>
<div class="note-popup-footer">
  <button class="btn" id="noteClearBtn">Clear note</button>
  <button class="btn" id="noteSaveBtn" style="font-weight:600">Save</button>
</div>\`;
  popup.onclick = e => e.stopPropagation();
  document.body.appendChild(overlay);
  document.body.appendChild(popup);
  document.getElementById('inPlanningSelect').value = getInPlanning(bugId) ? '1' : '';
  document.getElementById('grabOverrideSelect').value = getGrabOverride(bugId);
  document.getElementById('noteSaveBtn').onclick = saveNotePopup;
  document.getElementById('noteClearBtn').onclick = () => { document.getElementById('noteText').value = ''; saveNotePopup(); };
  document.getElementById('labelInput').focus();
}
function saveNotePopup() {
  if (notePopupBugId == null) return;
  const text = (document.getElementById('noteText')?.value || '').trim();
  const label = (document.getElementById('labelInput')?.value || '').trim();
  const grabOv = document.getElementById('grabOverrideSelect')?.value || '';
  const planning = document.getElementById('inPlanningSelect')?.value === '1';
  setNote(notePopupBugId, text);
  setLabel(notePopupBugId, label);
  setGrabOverride(notePopupBugId, grabOv);
  setInPlanning(notePopupBugId, planning);
  closeNotePopup();
  updateLabelFilterUI();
  render();
}
function closeNotePopup() {
  document.getElementById('noteOverlay')?.remove();
  document.getElementById('notePopup')?.remove();
  notePopupBugId = null;
}
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeNotePopup(); });

// ── components list ──
const allComps = [...new Set(BUGS.map(b => b.component))].sort();
const grp = document.getElementById('compFilterGroup');
allComps.forEach(c => {
  const btn = document.createElement('button');
  btn.className = 'chip'; btn.dataset.comp = c;
  btn.textContent = c.replace(/^DOM: /,'');
  grp.appendChild(btn);
});

// ── render ──
function render() {
  const sinceMs = activeSince ? new Date(activeSince).getTime() : 0;
  let rows = BUGS.filter(b => {
    if (!activeSpec.has(specClass(b))) return false;
    if (activeComp !== 'all' && b.component !== activeComp) return false;
    if (sinceMs && new Date(b.creation_time).getTime() < sinceMs) return false;
    if (hideShipped && isShippedNightly(b)) return false;
    if (showGrabOnly && !grabKind(b)) return false;
    if (showNotesOnly && !getNote(b.id)) return false;
    if (activeLabel && getLabel(b.id) !== activeLabel) return false;
    return true;
  });

  rows.sort((a, b) => {
    let av = a[sortCol], bv = b[sortCol];
    if (sortCol === '_specStatus') { av = STATUS_RANK[a._specStatus]??0; bv = STATUS_RANK[b._specStatus]??0; }
    if (av < bv) return sortDir;
    if (av > bv) return -sortDir;
    return 0;
  });

  const tbody = document.getElementById('bugBody');
  tbody.innerHTML = rows.map(b => {
    const cls = specClass(b);
    const updated = b.last_change_time ? b.last_change_time.slice(0,10) : '';
    const note = getNote(b.id);
    const isPlanning = getInPlanning(b.id);
    const noteTitle = isPlanning ? 'In Planning — click to edit' : note ? esc(note.length > 80 ? note.slice(0,80) + '…' : note) : 'Add note / set planning status';
    return \`<tr class="status-\${cls}">
      <td class="status-bar td-pin"><span class="status-stripe"></span></td>
      <td class="td-id"><a class="bug-id" href="https://bugzilla.mozilla.org/show_bug.cgi?id=\${b.id}" target="_blank" rel="noopener">\${b.id}</a>\${shippedBadge(b)}\${statusBadge(b) || grabBadge(b)}</td>
      <td class="summary-cell"><div class="summary-inner"><a href="https://bugzilla.mozilla.org/show_bug.cgi?id=\${b.id}" target="_blank" rel="noopener">\${esc(b.summary)}</a>\${getLabel(b.id) ? \`<span class="label-tag" data-labelval="\${esc(getLabel(b.id))}" title="Filter by this label">\${esc(getLabel(b.id))}</span>\` : ''}</div></td>
      <td><span class="comp-badge" title="\${esc(b.component)}">\${esc(b.component.replace(/^DOM: /,''))}</span></td>
      <td>\${specBadge(b)}\${spBadge(b) ? \`<br>\${spBadge(b)}\` : ''}</td>
      <td class="date-cell">\${specDateCell(b)}</td>
      <td class="pri-cell \${priClass(b.priority)}">\${b.priority||'—'}</td>
      <td class="date-cell">\${updated}</td>
      <td style="text-align:center"><button class="note-btn\${note?' has-note':''}" data-bugid="\${b.id}" data-summary="\${esc(b.summary)}" title="\${noteTitle}">\${note ? '✎' : '·'}</button></td>
    </tr>\`;
  }).join('');

  document.getElementById('emptyMsg').hidden = rows.length > 0;
  document.getElementById('statTotal').textContent = rows.length;
  document.getElementById('statMerged').textContent = rows.filter(b=>b._specStatus==='merged').length;
  document.getElementById('statClosed').textContent = rows.filter(b=>['closed','pr-closed'].includes(b._specStatus)).length;
  document.getElementById('statOpen').textContent = rows.filter(b=>b._specStatus==='open').length;
}

function esc(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

// ── freshness ──
document.getElementById('freshnessLabel').textContent = 'Updated ' + new Date(UPDATED_AT).toLocaleDateString(undefined, {year:'numeric',month:'short',day:'numeric'});

// ── sort headers ──
document.querySelectorAll('th.sortable').forEach(th => {
  th.addEventListener('click', () => {
    const col = th.dataset.col;
    if (sortCol === col) sortDir *= -1; else { sortCol = col; sortDir = -1; }
    document.querySelectorAll('th .sort-indicator').forEach(s => s.textContent = '');
    th.querySelector('.sort-indicator').textContent = sortDir === -1 ? ' ↓' : ' ↑';
    render();
  });
});

// ── spec filter chips ──
document.querySelectorAll('[data-spec]').forEach(btn => {
  btn.addEventListener('click', () => {
    const v = btn.dataset.spec;
    const normalized = new Set(['merged','pr-closed','closed','open','none']);
    // map chip value to status values
    const map = {merged:['merged'],closed:['closed','pr-closed'],open:['open'],none:['none','error','rate-limited']};
    const targets = map[v] || [v];
    const allOn = targets.every(t => activeSpec.has(t));
    targets.forEach(t => allOn ? activeSpec.delete(t) : activeSpec.add(t));
    btn.classList.toggle('active', !allOn);
    render();
  });
});

// ── shipped filter ──
document.getElementById('hideShippedBtn').addEventListener('click', function() {
  hideShipped = !hideShipped;
  this.classList.toggle('active', hideShipped);
  render();
});

// ── component filter ──
document.getElementById('compFilterGroup').addEventListener('click', e => {
  const btn = e.target.closest('[data-comp]');
  if (!btn) return;
  activeComp = btn.dataset.comp;
  document.querySelectorAll('[data-comp]').forEach(b => b.classList.toggle('active', b === btn));
  render();
});

// ── since filter ──
document.getElementById('sinceSelect').addEventListener('change', e => {
  activeSince = e.target.value;
  render();
});

// ── theme toggle ──
document.getElementById('themeBtn').addEventListener('click', () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
});

// ── grab filter ──
document.getElementById('grabFilterBtn').addEventListener('click', function() {
  showGrabOnly = !showGrabOnly;
  this.classList.toggle('active', showGrabOnly);
  render();
});

// ── notes filter ──
document.getElementById('notesFilterBtn').addEventListener('click', function() {
  showNotesOnly = !showNotesOnly;
  this.classList.toggle('active', showNotesOnly);
  render();
});

// ── label filter ──
document.getElementById('clearLabelBtn').addEventListener('click', () => {
  activeLabel = '';
  updateLabelFilterUI();
  render();
});

// ── note button + label chip delegation ──
document.getElementById('bugBody').addEventListener('click', e => {
  const chip = e.target.closest('.label-tag[data-labelval]');
  if (chip) {
    activeLabel = chip.dataset.labelval;
    updateLabelFilterUI();
    render();
    return;
  }
  const btn = e.target.closest('.note-btn');
  if (!btn) return;
  openNotePopup(Number(btn.dataset.bugid), btn.dataset.summary);
});

// ── CSV export ──
document.getElementById('exportBtn').addEventListener('click', () => {
  const sinceMs = activeSince ? new Date(activeSince).getTime() : 0;
  const visible = BUGS.filter(b => {
    if (!activeSpec.has(specClass(b))) return false;
    if (activeComp !== 'all' && b.component !== activeComp) return false;
    if (sinceMs && new Date(b.creation_time).getTime() < sinceMs) return false;
    return true;
  });
  const q = v => '"' + String(v||'').replace(/"/g,'""') + '"';
  const header = ['Bug ID','Summary','Component','Priority','Severity','Type','Spec status','Spec date','Spec last active','Spec URL','Firefox Nightly','Grab','Notes','Created','Last changed','Assigned to'];
  const csv = [header, ...visible.map(b => [
    b.id, q(b.summary), q(b.component), b.priority, b.severity,
    b.type, b._specStatus, b._specClosedAt?.slice(0,10)||'',
    b._specUpdatedAt?.slice(0,10)||'', b._specUrl,
    b._firefoxNightly, grabKind(b), q(getNote(b.id)),
    b.creation_time?.slice(0,10), b.last_change_time?.slice(0,10), q(b.assigned_to),
  ])].map(r => r.join(',')).join('\\r\\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], {type:'text/csv'}));
  a.download = 'dom-spec-gaps-' + new Date().toISOString().slice(0,10) + '.csv';
  a.click(); URL.revokeObjectURL(a.href);
});

// ── initial render ──
console.log('[tracker] calling render(), BUGS.length=', BUGS.length);
try {
  render();
  console.log('[tracker] render() done, statTotal=', document.getElementById('statTotal').textContent);
} catch(e) {
  console.error('[tracker] render() threw:', e);
}
</script>
</body>
</html>`;
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  logln('=== DOM Core Spec Gap Tracker ===');

  logln('\nFetching bugs from Bugzilla...');
  const rawBugs = await fetchBugs();
  logln(`  Total unique bugs: ${rawBugs.length}`);

  // Promote Related URL (bug.url) into see_also when it's a GitHub spec link
  for (const bug of rawBugs) {
    if (bug.url && GH_SPEC_RE.test(bug.url)) {
      bug.see_also = [...new Set([...(bug.see_also || []), bug.url])];
    }
  }

  const descBugs = rawBugs.filter(b => !b.see_also?.some(u => GH_SPEC_RE.test(u)));
  if (descBugs.length) {
    logln();
    await fetchBugDescriptions(descBugs);
  }

  // Collect unique GitHub links
  const allLinks = new Map();
  for (const bug of rawBugs) {
    for (const link of extractGhLinks(bug.see_also)) {
      if (!allLinks.has(link.url)) allLinks.set(link.url, link);
    }
  }

  logln(`\nPhase 4 — checking ${allLinks.size} GitHub links`);
  let ghDone = 0;
  await runPool([...allLinks.values()], 8, async (link) => {
    const result = await checkGhLink(link.url);
    link.ghStatus           = result.status;
    link.ghTitle            = result.title;
    link.closedAt           = result.closedAt;
    link.updatedAt          = result.updatedAt || '';
    link.implementerShipped = result.implementerShipped || false;
    log(`\r  ${++ghDone}/${allLinks.size} done`);
  });
  logln();

  // Annotate bugs
  for (const bug of rawBugs) {
    bug._specStatus         = 'none';
    bug._specTitle          = '';
    bug._specUrl            = '';
    bug._specClosedAt       = '';
    bug._specUpdatedAt      = '';
    bug._implementerShipped = false;
    bug._firefoxNightly = bug.cf_status_firefox_nightly || '';
    for (const link of extractGhLinks(bug.see_also)) {
      const l = allLinks.get(link.url);
      if (!l) continue;
      if (l.implementerShipped) bug._implementerShipped = true;
      if (rankStatus(l.ghStatus) > rankStatus(bug._specStatus)) {
        bug._specStatus    = l.ghStatus;
        bug._specTitle     = l.ghTitle;
        bug._specUrl       = link.url;
        bug._specClosedAt  = l.closedAt || '';
        bug._specUpdatedAt = l.updatedAt || '';
      }
    }
  }

  // Phase 5 — Mozilla standards-positions
  const SP_RE = /https?:\/\/github\.com\/mozilla\/standards-positions\/issues\/(\d+)/i;
  const spLinks = new Map();
  for (const bug of rawBugs) {
    const urls = [...(bug.see_also || [])];
    if (bug.url) urls.push(bug.url);
    for (const u of urls) {
      if (SP_RE.test(u) && !spLinks.has(u)) spLinks.set(u, u);
    }
  }
  if (spLinks.size) {
    logln(`\nPhase 5 — checking ${spLinks.size} standards-positions links`);
    const spHeaders = { Accept: 'application/vnd.github+json', 'User-Agent': 'dom-spec-gap-tracker', 'X-GitHub-Api-Version': '2022-11-28' };
    if (GH_TOKEN) spHeaders['Authorization'] = `Bearer ${GH_TOKEN}`;
    const spResults = new Map();
    await runPool([...spLinks.keys()], 4, async (u) => {
      const m = SP_RE.exec(u);
      if (!m) return;
      try {
        const r = await timedFetch(`https://api.github.com/repos/mozilla/standards-positions/issues/${m[1]}`, { headers: spHeaders }, 12000);
        if (!r.ok) { spResults.set(u, { position: '', spUrl: u }); return; }
        const d = await r.json();
        const lbls = (d.labels || []).map(l => l.name.toLowerCase());
        let position = d.state === 'open' ? 'open' : '';
        for (const l of lbls) {
          if (l.includes('positive') && !l.includes('non')) { position = 'positive'; break; }
          if (l.includes('neutral')) { position = 'neutral'; break; }
          if (l.includes('negative') || l.includes('harmful')) { position = 'negative'; break; }
          if (l.includes('defer')) { position = 'defer'; break; }
        }
        spResults.set(u, { position, spUrl: u });
      } catch(e) { spResults.set(u, { position: '', spUrl: u }); }
    });
    for (const bug of rawBugs) {
      bug._standardsPosition = '';
      bug._standardsPositionUrl = '';
      const urls = [...(bug.see_also || [])];
      if (bug.url) urls.push(bug.url);
      for (const u of urls) {
        if (spResults.has(u)) {
          const sp = spResults.get(u);
          bug._standardsPosition = sp.position;
          bug._standardsPositionUrl = u;
          break;
        }
      }
    }
    logln(' done');
  } else {
    for (const bug of rawBugs) { bug._standardsPosition = ''; bug._standardsPositionUrl = ''; }
  }

  // Exclude wpt-sync bot bugs
  const bugs = rawBugs.filter(b => !WPT_SYNC_RE.test(b.assigned_to || ''));

  const updatedAt = new Date().toISOString();
  logln('\nGenerating index.html...');
  const html = generateHtml(bugs, updatedAt);
  fs.writeFileSync(path.join(ROOT, 'index.html'), html, 'utf8');

  const wptFiltered = rawBugs.length - bugs.length;
  logln('\nDone.');
  logln(`  Total:  ${bugs.length} (${wptFiltered} wpt-sync bugs excluded)`);
  logln(`  Merged: ${bugs.filter(b => b._specStatus === 'merged').length}`);
  logln(`  Closed: ${bugs.filter(b => ['closed','pr-closed'].includes(b._specStatus)).length}`);
  logln(`  Open:   ${bugs.filter(b => b._specStatus === 'open').length}`);
  logln(`  None:   ${bugs.filter(b => b._specStatus === 'none').length}`);
  if (rateLimited) logln('\n  [!] GitHub rate limit was hit — some statuses may be missing. Add GITHUB_TOKEN for 5000 req/hr.');
}

main().catch(e => { console.error(e); process.exit(1); });
