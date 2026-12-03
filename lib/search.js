// Full-text search across all transcripts, powered by ripgrep.
// Three layers, merged: instant title/project matches from the index; content
// matches in main session files; content matches in subagent/workflow files,
// attributed to their parent session. A Claude hit with no clean snippet is
// still listed. A Codex or Grok hit that is only hidden text is not.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { zstdBin } = require('./lines');
const { PROJECTS_DIR, cleanPrompt } = require('./scanner');
const { codexDisplayText, SESSIONS_DIR, ARCHIVED_DIR } = require('./codex');
const { grokDisplayText, SESSIONS_DIR: GROK_DIR } = require('./grok');

async function rgCandidates() {
  const system = ['/opt/homebrew/bin/rg', '/usr/local/bin/rg', 'rg'];
  try {
    const { rgPath } = await import('@vscode/ripgrep');
    // spawn needs the executable on disk, outside Electron's ASAR archive.
    const bundled = rgPath.replace(/([/\\]app\.asar)(?=[/\\]node_modules[/\\])/, '$1.unpacked');
    return [bundled, ...system];
  } catch {
    return system;
  }
}

// Main file:  <proj>/<uuid>.jsonl
// Nested:     <proj>/<uuid>/subagents/..., <proj>/<uuid>/workflows/..., etc.
function sessionIdFromPath(filePath) {
  const grok = filePath.match(/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/chat_history\.jsonl$/i);
  if (grok) return { id: grok[1].toLowerCase(), isMain: true };
  // Keep the case on disk. Claude ids are the filename, and lowercasing them
  // would miss a session whose basename is not already lowercase.
  const m = filePath.match(/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\.jsonl$|\/)/i);
  return m ? { id: m[1], isMain: m[2] === '.jsonl' } : null;
}

// Collect matches keyed by session id. Unmappable files never consume the cap.
function runRg(binary, query, locate, maxSessions, roots, maxCount, zstd) {
  return new Promise((resolve) => {
    const live = (roots || []).filter((r) => {
      try { return r && fs.existsSync(r); } catch { return false; }
    });
    const args = [
      '--json', '--ignore-case', '--fixed-strings',
      '--max-count', String(maxCount || 8),
      '--glob', '*.jsonl',
      '--no-ignore', '--hidden',
      '-e', query,
    ];
    if (zstd) args.push('--search-zip', '--glob', 'rollout-*.jsonl.zst');
    // Raw lines are JSON, so quotes/backslashes/newlines in the query only
    // match in their escaped form: search for that spelling too.
    const jsonForm = JSON.stringify(query).slice(1, -1);
    if (jsonForm !== query) args.push('-e', jsonForm);
    for (const root of live) args.push(root);

    // Finder may start the app without Homebrew on PATH. rg locates zstd by name.
    const env = { ...process.env };
    if (zstd) env.PATH = [path.dirname(zstd), env.PATH].filter(Boolean).join(path.delimiter);
    // Probe the executable when there are no roots. A pathless search would scan cwd.
    const child = spawn(binary, live.length ? args : ['--version'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.setEncoding('utf8');
    const bySession = new Map();
    let sawSummary = false;
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        if (obj.type === 'summary') sawSummary = true;
        if (obj.type !== 'match') continue;
        const file = obj.data.path.text;
        if (!file) continue;
        const at = locate(file);
        if (!at) continue;
        let entry = bySession.get(at.id);
        const existing = entry && (at.isMain ? entry.main : entry.subs.get(file));
        if (existing && existing.length >= 2) continue;
        if (entry && !at.isMain && !existing && entry.subs.size >= 3) continue;
        const snippet = snippetFromLine(obj.data.lines, query, at.agent, !at.isMain);
        if (!snippet && (at.agent === 'codex' || at.agent === 'grok')) continue;
        if (!entry) {
          if (bySession.size >= maxSessions) { child.kill(); continue; }
          entry = { main: null, subs: new Map() };
          bySession.set(at.id, entry);
        }
        if (at.isMain) {
          if (!entry.main) entry.main = [];
          if (snippet) entry.main.push(snippet);
        } else {
          if (!existing) entry.subs.set(file, []);
          if (snippet) entry.subs.get(file).push(snippet);
        }
      }
    });
    child.on('close', (code) => {
      // rg exits 1 for no matches and can exit 2 after returning partial results.
      const completed = child.killed || code === 0 || code === 1 || (code === 2 && (sawSummary || bySession.size > 0));
      resolve(completed ? bySession : null);
    });
    child.on('error', () => resolve(null));
  });
}

function displayableTextFromLine(obj, agent) {
  if (agent === 'codex') return codexDisplayText(obj);
  if (agent === 'grok') return grokDisplayText(obj);
  // Pull out only text a human saw: prompts, assistant text, thinking,
  // tool commands/results, titles.
  if (obj.type === 'ai-title' && obj.aiTitle) return { role: 'title', text: obj.aiTitle };
  if (obj.type === 'custom-title' && obj.customTitle) return { role: 'title', text: obj.customTitle };
  if (obj.type === 'summary' && obj.summary) return { role: 'title', text: obj.summary };
  if (obj.type === 'user' && obj.message && !obj.isMeta) {
    const c = obj.message.content;
    if (typeof c === 'string') return { role: 'user', text: cleanPrompt(c) };
    if (Array.isArray(c)) {
      const texts = c.filter((b) => b && b.type === 'text').map((b) => b.text);
      if (texts.length) return { role: 'user', text: cleanPrompt(texts.join('\n')) };
      const results = c.filter((b) => b && b.type === 'tool_result');
      if (results.length) {
        const t = results.map((b) => typeof b.content === 'string' ? b.content
          : Array.isArray(b.content) ? b.content.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : '').join('\n');
        return { role: 'tool result', text: t };
      }
    }
  } else if (obj.type === 'assistant' && obj.message && Array.isArray(obj.message.content)) {
    for (const b of obj.message.content) {
      if (b && b.type === 'text' && b.text) return { role: 'assistant', text: b.text };
      if (b && b.type === 'thinking' && b.thinking) return { role: 'thinking', text: b.thinking };
      if (b && b.type === 'tool_use') {
        let s = '';
        try { s = JSON.stringify(b.input); } catch {}
        return { role: b.name || 'tool', text: s };
      }
    }
  }
  return null;
}

function makeSnippet(text, query, radius = 90) {
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return null;
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + query.length + radius);
  let snip = text.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) snip = '…' + snip;
  if (end < text.length) snip = snip + '…';
  return snip;
}

function snippetFromLine(lines, query, agent, subagent) {
  try {
    // rg base64-encodes a line containing invalid UTF-8.
    const raw = lines.text ?? Buffer.from(lines.bytes, 'base64').toString('utf8');
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return null;
    const d = displayableTextFromLine(obj, agent);
    if (!d || typeof d.text !== 'string' || typeof d.role !== 'string') return null;
    const snippet = makeSnippet(d.text, query);
    if (!snippet) return null;
    return { role: subagent ? `subagent · ${d.role}` : d.role, snippet, uuid: subagent ? null : (obj.uuid || null) };
  } catch { return null; }
}

async function searchArchive(query, sessionsById, maxSessions = 50, opts = {}) {
  const q = (query || '').trim();
  if (q.length < 2) return { results: [], contentSearchAvailable: true };
  const ql = q.toLowerCase();

  const results = new Map(); // sid -> { sessionId, snippets }
  const add = (sid, snips) => {
    const r = results.get(sid) || { sessionId: sid, snippets: [] };
    for (const s of snips) if (r.snippets.length < 3) r.snippets.push(s);
    results.set(sid, r);
  };

  // Layer 1: instant title / project matches from the index
  for (const [sid, s] of sessionsById) {
    if (results.size >= 20) break;
    const title = (s.title || '').toLowerCase();
    const proj = (s.projectPath || '').toLowerCase();
    if (title.includes(ql)) add(sid, [{ role: 'title', snippet: makeSnippet(s.title, q) || s.title, uuid: null }]);
    else if (proj.includes(ql)) add(sid, [{ role: 'project', snippet: s.projectPath, uuid: null }]);
  }

  // A folded Codex child is its own rollout. Hits in that file belong to the
  // parent, which is the session in the list.
  const codexFiles = new Map();
  let hasCompressed = false;
  for (const s of sessionsById.values()) {
    if (s.agent !== 'codex') continue;
    codexFiles.set(s.filePath, { id: s.id, isMain: true, agent: 'codex' });
    if (s.filePath.endsWith('.zst')) hasCompressed = true;
    for (const sub of s.subagents || []) {
      codexFiles.set(sub.filePath, { id: s.id, isMain: false, agent: 'codex' });
      if (sub.filePath.endsWith('.zst')) hasCompressed = true;
    }
  }
  const locate = (file) => {
    const indexed = codexFiles.get(file);
    if (indexed) return indexed;
    if (path.basename(file).startsWith('rollout-')) return null;
    const at = sessionIdFromPath(file);
    const session = at && sessionsById.get(at.id);
    return session && session.agent !== 'codex' ? { ...at, agent: session.agent } : null;
  };

  // Layer 2 + 3: content matches (main files and subagent/workflow files)
  const roots = opts.roots || [PROJECTS_DIR, SESSIONS_DIR, ARCHIVED_DIR, GROK_DIR];
  const zstd = hasCompressed && zstdBin();
  let hits = null;
  for (const binary of opts.rgCandidates || await rgCandidates()) {
    hits = await runRg(binary, q, locate, maxSessions, roots, opts.maxCount || 400, zstd);
    if (hits !== null) break;
  }
  for (const [sid, entry] of hits || []) {
    let snips = (entry.main || []).concat(...entry.subs.values()).slice(0, 2);
    if (!snips.length) {
      snips = [{
        role: entry.main ? 'match' : 'subagent',
        snippet: entry.main
          ? 'matches inside session data'
          : 'matches inside this session’s subagent transcripts',
        uuid: null,
      }];
    }
    add(sid, snips);
  }

  const sorted = [...results.values()].sort((a, b) => {
    const sa = sessionsById.get(a.sessionId), sb = sessionsById.get(b.sessionId);
    return ((sb && sb.lastTs) || 0) - ((sa && sa.lastTs) || 0);
  }).slice(0, 60);
  return { results: sorted, contentSearchAvailable: hits !== null };
}

async function search(...args) {
  return (await searchArchive(...args)).results;
}

module.exports = { search, searchArchive };
