// Codex and Grok readers. These assert the failures found in the outside
// Codex PR: flag-shaped session ids, double-counted usage, zero usage when
// a rollout has no turn id, and search hits inside encrypted reasoning.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CODEX_RESUME_TEMPLATE_DEFAULT, GROK_RESUME_TEMPLATE_DEFAULT, buildResumeCmd } = require('../lib/resume');
const {
  acceptSessionId, codexDisplayText, extractCodexMeta, parseCodexSession, assembleCodexSessions, projectKeyFromCwd,
} = require('../lib/codex');
const { grokDisplayText, extractGrokMeta, parseGrokSession } = require('../lib/grok');
const { claimSessionIds } = require('../lib/scanner');
const { search, searchArchive } = require('../lib/search');
const { exportSession } = require('../lib/export');
const { sumPriced } = require('../lib/pricing');
const { forEachLine } = require('../lib/lines');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hindcast-agents-'));
let fail = 0;
function check(name, cond, extra) {
  console.log(`${cond ? ' ok ' : 'FAIL'}  ${name}${extra ? '  [' + extra + ']' : ''}`);
  if (!cond) fail++;
}
function write(name, lines) {
  const p = path.join(DIR, name);
  fs.writeFileSync(p, lines.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return p;
}
const UUID = '01a1299e-e451-7013-abb2-015473bbe9b8';
const UUID2 = '01a15e6c-d5ef-71e1-91f0-1e61f65dfb4e';

function env(type, payload, timestamp) {
  return { timestamp, type, payload };
}
function countLine(ts, lastOut, totalOut) {
  return env('event_msg', {
    type: 'token_count',
    info: {
      last_token_usage: { input_tokens: 1, output_tokens: lastOut, cached_input_tokens: 0 },
      total_token_usage: { input_tokens: 1, output_tokens: totalOut, cached_input_tokens: 0 },
    },
  }, ts);
}

(async () => {
  const id = '01a1299e-e451-7013-abb2-015473bbe9b8';
  check('project key matches Claude directory name',
    projectKeyFromCwd('/Users/karanbansal/100x-karan/open-source') === '-Users-karanbansal-100x-karan-open-source');
  check('flag-shaped id is rejected', acceptSessionId('--dangerously-bypass-approvals-and-sandbox', 'x') === null);
  check('filename id is used when the file claims a flag',
    acceptSessionId('--dangerously-bypass-approvals-and-sandbox',
      `rollout-2026-01-01T00-00-00-${id}.jsonl`) === id);
  check('codex resume puts -- before the id',
    buildResumeCmd(CODEX_RESUME_TEMPLATE_DEFAULT, '/tmp/x', id) === `cd -- '/tmp/x' && codex resume -- '${id}'`);
  check('grok resume quotes the id',
    buildResumeCmd(GROK_RESUME_TEMPLATE_DEFAULT, '/tmp/x', id) === `cd -- '/tmp/x' && grok --resume '${id}'`);

  const noTurn = write(`rollout-2026-01-02T00-00-00-${id}.jsonl`, [
    env('session_meta', { id, cwd: '/tmp/proj' }, '2026-01-02T00:00:00.000Z'),
    env('turn_context', { model: 'gpt-5.4', cwd: '/tmp/proj' }, '2026-01-02T00:00:01.000Z'),
    countLine('2026-01-02T00:00:02.000Z', 10, 10),
  ]);
  const meta1 = await extractCodexMeta(noTurn);
  const out1 = meta1.usageRecords.reduce((n, r) => n + r.out, 0);
  check('token_count without a turn id still counts', out1 === 10, String(out1));

  const doubled = write(`rollout-2026-01-03T00-00-00-${id}.jsonl`, [
    env('session_meta', { id, cwd: '/tmp/proj' }, '2026-01-03T00:00:00.000Z'),
    env('turn_context', { model: 'gpt-5.4' }, '2026-01-03T00:00:01.000Z'),
    env('token_usage_record', { response_id: 'resp-1', usage: { input_tokens: 3, output_tokens: 10, cached_input_tokens: 1 } }, '2026-01-03T00:00:02.000Z'),
    countLine('2026-01-03T00:00:02.000Z', 10, 10),
  ]);
  const meta2 = await extractCodexMeta(doubled);
  const out2 = meta2.usageRecords.reduce((n, r) => n + r.out, 0);
  check('a usage record suppresses the matching token_count', out2 === 10, String(out2));

  const withCache = write(`rollout-2026-01-06T00-00-00-${id}.jsonl`, [
    env('session_meta', { id, cwd: '/tmp/proj' }, '2026-01-06T00:00:00.000Z'),
    env('token_usage_record', {
      response_id: 'resp-c',
      usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 1 },
    }, '2026-01-06T00:00:01.000Z'),
  ]);
  const metaCache = await extractCodexMeta(withCache);
  check('cached prompt tokens are not also counted as input',
    metaCache.usageRecords[0].in === 6 && metaCache.usageRecords[0].cr === 4,
    JSON.stringify(metaCache.usageRecords[0]));

  const born = '2026-01-04T00:00:00.000Z';
  const child = write(`rollout-2026-01-04T00-00-00-${UUID2}.jsonl`, [
    env('session_meta', { id: UUID2, cwd: '/tmp/proj', forked_from_id: id }, born),
    env('turn_context', { model: 'gpt-5.4' }, born),
    countLine(born, 100, 100),
    countLine('2026-01-04T00:00:05.000Z', 5, 105),
  ]);
  const meta3 = await extractCodexMeta(child);
  const out3 = meta3.usageRecords.reduce((n, r) => n + r.out, 0);
  check('inherited usage is not counted again on a restatement', out3 === 5, String(out3));

  const hidden = {
    type: 'response_item',
    payload: { type: 'reasoning', encrypted_content: 'needle-secret', summary: [] },
  };
  const visible = {
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'needle visible' }] },
  };
  const injected = {
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\nneedle secret\n</environment_context>' }] },
  };
  check('encrypted reasoning is not searchable text', codexDisplayText(hidden) === null);
  check('a real prompt is searchable text', codexDisplayText(visible).text === 'needle visible');
  check('injected context is not a title', codexDisplayText(injected) === null);

  const titled = write(`rollout-2026-01-05T00-00-00-${id}.jsonl`, [
    env('session_meta', { id: '--dangerously-bypass-approvals-and-sandbox', cwd: '/Users/karanbansal/100x-karan/open-source' }, '2026-01-05T00:00:00.000Z'),
    injected,
    visible,
  ]);
  // session_meta id is hostile; the filename holds the real id. The visible
  // line above is not wrapped in an envelope timestamp, so rewrite the file.
  fs.writeFileSync(titled, [
    env('session_meta', { id: '--not-an-id', cwd: '/Users/karanbansal/100x-karan/open-source' }, '2026-01-05T00:00:00.000Z'),
    { timestamp: '2026-01-05T00:00:01.000Z', type: 'response_item', payload: injected.payload },
    { timestamp: '2026-01-05T00:00:02.000Z', type: 'response_item', payload: visible.payload },
  ].map((o) => JSON.stringify(o)).join('\n'));
  const meta4 = await extractCodexMeta(titled);
  check('hostile session_meta id falls back to the filename', meta4.threadId === id, meta4.threadId);
  check('title is the person prompt, not the injected block', meta4.title === 'needle visible', meta4.title);
  check('codex project key joins the Claude row', meta4.cwd && projectKeyFromCwd(meta4.cwd) === '-Users-karanbansal-100x-karan-open-source');

  const parent = {
    filePath: '/tmp/parent.jsonl', size: 1, mtime: 1,
    meta: { threadId: id, cwd: '/tmp/proj', usageRecords: [{ id: 'cx:same', out: 4 }], subagent: null, title: 'parent' },
  };
  const sub = {
    filePath: '/tmp/child.jsonl', size: 1, mtime: 2,
    meta: {
      threadId: UUID2, cwd: '/tmp/proj', title: 'child',
      usageRecords: [{ id: 'cx:same', out: 4 }, { id: 'cx:new', out: 1 }],
      subagent: { parentId: id, nickname: 'reviewer', role: 'review' },
    },
  };
  const cachedRecords = parent.meta.usageRecords;
  const folded = assembleCodexSessions([parent, sub]);
  check('a subagent folds into its parent', folded.length === 1 && folded[0].subagents.length === 1);
  check('folded usage keeps both records for the later dedup', folded[0].usageRecords.length === 3);
  check('folding does not append into the cached record list', cachedRecords.length === 1);

  const newer = assembleCodexSessions([
    { filePath: '/old.jsonl', mtime: 1, size: 1, meta: { threadId: id, cwd: '/tmp/proj', title: 'old', usageRecords: [], subagent: null } },
    { filePath: '/new.jsonl', mtime: 9, size: 1, meta: { threadId: id, cwd: '/tmp/proj', title: 'new', usageRecords: [], subagent: null } },
  ]);
  check('the newest file wins a duplicate thread id', newer.length === 1 && newer[0].title === 'new');

  const grandId = '01a1dd44-e451-7013-abb2-015473bbe9b8';
  const chain = assembleCodexSessions([
    { filePath: '/p.jsonl', mtime: 1, size: 1, meta: { threadId: id, cwd: '/tmp/proj', title: 'p', usageRecords: [{ id: 'cx:p', out: 1 }], subagent: null } },
    { filePath: '/mid.jsonl', mtime: 2, size: 1, meta: { threadId: UUID2, cwd: '/tmp/proj', title: 'mid', usageRecords: [{ id: 'cx:mid', out: 2 }], subagent: { parentId: id } } },
    { filePath: '/grand.jsonl', mtime: 3, size: 1, meta: { threadId: grandId, cwd: '/tmp/proj', title: 'grand', usageRecords: [{ id: 'cx:grand', out: 3 }], subagent: { parentId: UUID2 } } },
  ]);
  check('a grandchild folds into the top session', chain.length === 1 && chain[0].subagents.length === 2 && chain[0].usageRecords.length === 3);

  const grokDir = path.join(DIR, 'grok');
  const sid = UUID;
  const sessionDir = path.join(grokDir, sid);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'summary.json'), JSON.stringify({
    info: { id: sid, cwd: '/tmp/proj' },
    generated_title: 'Grok title',
    created_at: '2026-02-01T00:00:00.000Z',
    updated_at: '2026-02-01T01:00:00.000Z',
    current_model_id: 'grok-4.7',
  }));
  fs.writeFileSync(path.join(sessionDir, 'usage.json'), JSON.stringify({
    session: { inputTokens: 10, outputTokens: 4, cachedReadTokens: 2, cacheCreationTokens: 0, costUsdTicks: 87376560000, primaryModelId: 'grok-4.7' },
  }));
  fs.writeFileSync(path.join(sessionDir, 'chat_history.jsonl'), [
    { type: 'user', synthetic_reason: 'startup', content: [{ type: 'text', text: 'needle hidden' }] },
    { type: 'user', content: [{ type: 'text', text: 'needle hello' }] },
    { type: 'reasoning', summary: [], encrypted_content: 'needle secret' },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'needle thinks' }] },
    { type: 'assistant', content: 'needle answer' },
  ].map((o) => JSON.stringify(o)).join('\n'));
  const gmeta = await extractGrokMeta({
    id: sid, dir: sessionDir,
    chatPath: path.join(sessionDir, 'chat_history.jsonl'),
    summaryPath: path.join(sessionDir, 'summary.json'),
    usagePath: path.join(sessionDir, 'usage.json'),
    project: '-tmp-proj', projectPath: '/tmp/proj',
  });
  check('grok tokens come from usage.json', gmeta.usageRecords[0].out === 4 && gmeta.usageRecords[0].in === 8, JSON.stringify(gmeta.usageRecords[0]));
  check('grok ticks are not copied onto the session', gmeta.costUsdTicks == null && gmeta.usageRecords[0].costUsdTicks == null);
  check('synthetic grok lines are not user turns', gmeta.userTurns === 1, String(gmeta.userTurns));
  const synth = { type: 'user', synthetic_reason: 'startup', content: [{ type: 'text', text: 'needle hidden' }] };
  const enc = { type: 'reasoning', summary: [], encrypted_content: 'needle secret' };
  check('synthetic grok text is not searchable', grokDisplayText(synth) === null);
  check('encrypted grok reasoning is not searchable', grokDisplayText(enc) === null);
  check('grok summary text is searchable', grokDisplayText({ type: 'reasoning', summary: [{ text: 'needle thinks' }] }).text.includes('needle thinks'));

  const emptyId = '01a1cc33-e451-7013-abb2-015473bbe9b8';
  const emptyDir = path.join(DIR, 'grok-empty', emptyId);
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.writeFileSync(path.join(emptyDir, 'summary.json'), JSON.stringify({ info: { id: emptyId, cwd: '/tmp/proj' } }));
  fs.writeFileSync(path.join(emptyDir, 'usage.json'), JSON.stringify({ session: {} }));
  fs.writeFileSync(path.join(emptyDir, 'chat_history.jsonl'), '');
  const emptyMeta = await extractGrokMeta({
    id: emptyId, dir: emptyDir,
    chatPath: path.join(emptyDir, 'chat_history.jsonl'),
    summaryPath: path.join(emptyDir, 'summary.json'),
    usagePath: path.join(emptyDir, 'usage.json'),
    project: '-tmp-proj', projectPath: '/tmp/proj',
  });
  check('an empty grok folder is not a prompt',
    emptyMeta.events === 0 && emptyMeta.userTurns === 0 && emptyMeta.usageRecords.length === 0);

  const clash = claimSessionIds([
    { id: 'same', agent: 'codex', filePath: '/codex.jsonl' },
    { id: 'same', agent: 'claude', filePath: '/claude.jsonl' },
    { id: 'only-codex', agent: 'codex', filePath: '/other.jsonl' },
  ]);
  const kept = clash.find((s) => s.id === 'same');
  check('claude keeps an id a codex file also claims', clash.length === 2 && kept && kept.agent === 'claude');

  const exported = exportSession({ title: 'T', agent: 'codex', id: UUID, models: {}, firstTs: 0 }, [], 'md');
  check('export names a codex session', exported.content.includes('> Codex session ·'));
  const exportedClaude = exportSession({ title: 'T', id: UUID, models: {}, firstTs: 0 }, [], 'md');
  check('export still names a claude session', exportedClaude.content.includes('> Claude Code session ·'));

  const q = 'zzneedlephrase';
  const hiddenLine = {
    timestamp: '2026-03-01T00:00:00.000Z', type: 'response_item',
    payload: { type: 'reasoning', encrypted_content: q + ' hidden', summary: [] },
  };
  const visibleLine = {
    timestamp: '2026-03-01T00:00:01.000Z', type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: q + ' visible' }] },
  };
  const searchId = '01a1aa11-e451-7013-abb2-015473bbe9b8';
  const searchFile = path.join(DIR, `rollout-2026-03-01T00-00-00-${searchId}.jsonl`);
  fs.writeFileSync(searchFile, [...Array(40).fill(hiddenLine), visibleLine].map((o) => JSON.stringify(o)).join('\n') + '\n');
  const onlyId = '01a1bb22-e451-7013-abb2-015473bbe9b8';
  const onlyFile = path.join(DIR, `rollout-2026-03-02T00-00-00-${onlyId}.jsonl`);
  fs.writeFileSync(onlyFile, Array(10).fill(hiddenLine).map((o) => JSON.stringify(o)).join('\n') + '\n');
  const byId = new Map([
    [searchId, { id: searchId, agent: 'codex', title: 'quiet', projectPath: '/tmp/proj', lastTs: 2, filePath: searchFile }],
    [onlyId, { id: onlyId, agent: 'codex', title: 'quiet', projectPath: '/tmp/proj', lastTs: 1, filePath: onlyFile }],
  ]);
  const hits = await search(q, byId, 50, { roots: [DIR] });
  const missing = path.join(DIR, 'absent-ripgrep');
  const limited = await searchArchive('quiet', byId, 50, { roots: [DIR], rgCandidates: [missing] });
  check('missing ripgrep preserves title results and reports limited search',
    !limited.contentSearchAvailable && limited.results.length === 2 &&
    limited.results.every((r) => r.snippets[0].role === 'title'));
  const { rgPath } = await import('@vscode/ripgrep');
  const stopped = path.join(DIR, 'stopped-rg');
  fs.writeFileSync(stopped, '#!/bin/sh\nkill -TERM $$\n', { mode: 0o755 });
  const recovered = await searchArchive(q, byId, 50, { roots: [DIR], rgCandidates: [missing, stopped, rgPath] });
  check('search tries the next executable and finds transcript text',
    recovered.contentSearchAvailable && recovered.results.some((r) => r.sessionId === searchId));
  const empty = await searchArchive(q, new Map(), 50, { roots: [], rgCandidates: [missing] });
  check('an empty archive still reports a missing search engine', !empty.contentSearchAvailable);
  const partial = path.join(DIR, 'partial-rg');
  fs.writeFileSync(partial, '#!/bin/sh\necho \'{"type":"summary"}\'\nexit 2\n', { mode: 0o755 });
  const noHits = await searchArchive(q, byId, 50, { roots: [DIR], rgCandidates: [partial, rgPath] });
  check('a completed scan with a file error does not retry or report a missing engine',
    noHits.contentSearchAvailable && noHits.results.length === 0);
  const hit = hits.find((h) => h.sessionId === searchId);
  const snip = hit && hit.snippets.map((s) => s.snippet).join(' ');
  check('a visible line still matches after hidden hits', !!hit && snip.includes('visible') && !snip.includes('hidden'), snip);
  check('encrypted-only codex text is not a hit', !hits.some((h) => h.sessionId === onlyId));

  const toolFile = write(`rollout-2026-03-03T00-00-00-${id}.jsonl`, [
    env('session_meta', { id, cwd: '/tmp/proj' }, '2026-03-03T00:00:00.000Z'),
    env('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run the check' }] }, '2026-03-03T00:00:01.000Z'),
    env('response_item', { type: 'function_call', name: 'exec', call_id: 'call-1', arguments: '{"cmd":"ls"}' }, '2026-03-03T00:00:02.000Z'),
    env('response_item', { type: 'function_call_output', call_id: 'call-1', output: 'zztoolneedlephrase ok' }, '2026-03-03T00:00:03.000Z'),
    env('response_item', {
      type: 'custom_tool_call_output', call_id: 'call-missing',
      output: [{ type: 'input_text', text: 'from parts' }, { type: 'input_image', image_url: 'data:image/png;base64,aaaa' }],
    }, '2026-03-03T00:00:04.000Z'),
    env('response_item', {
      type: 'agent_message', author: '/root/worker', recipient: '/root',
      content: [{ type: 'input_text', text: 'agent said hello' }],
    }, '2026-03-03T00:00:05.000Z'),
    env('response_item', {
      type: 'agent_message', author: '/root/a/worker', recipient: '/root/b/worker',
      content: [{ type: 'input_text', text: 'from the other worker' }],
    }, '2026-03-03T00:00:05.500Z'),
    env('response_item', {
      type: 'agent_message',
      content: [{ type: 'encrypted_content', encrypted_content: 'zztoolneedlephrase hidden' }],
    }, '2026-03-03T00:00:06.000Z'),
  ]);
  const toolMeta = await extractCodexMeta(toolFile);
  check('tool output is not a second tool run', toolMeta.toolCalls === 1, String(toolMeta.toolCalls));
  check('an agent message is not counted as the session reply', toolMeta.assistantMsgs === 0, String(toolMeta.assistantMsgs));
  const toolReel = await parseCodexSession(toolFile);
  const toolEvent = toolReel.events.find((e) => e.kind === 'tool' && e.callId === 'call-1');
  check('codex tool result is attached to its call',
    !!toolEvent && toolEvent.toolName === 'exec' && toolEvent.result === 'zztoolneedlephrase ok' && toolEvent.input.includes('ls'),
    JSON.stringify(toolEvent && { name: toolEvent.toolName, result: toolEvent.result }));
  const orphan = toolReel.events.find((e) => e.kind === 'tool' && e.callId === 'call-missing');
  check('array tool output keeps text and drops images', !!orphan && orphan.result === 'from parts', orphan && orphan.result);
  check('encrypted agent text is not shown', !toolReel.events.some((e) => (e.text || '').includes('hidden') || (e.result || '').includes('hidden')));
  const agentEv = toolReel.events.find((e) => e.kind === 'agent');
  check('an agent message keeps its speaker',
    !!agentEv && agentEv.speaker === 'worker → root' && agentEv.text === 'agent said hello'
      && !toolReel.events.some((e) => e.kind === 'assistant'),
    agentEv && agentEv.speaker);
  const otherWorker = toolReel.events.find((e) => e.kind === 'agent' && e.text === 'from the other worker');
  check('two agents with the same leaf stay distinct', otherWorker && otherWorker.speaker === 'a/worker → b/worker', otherWorker && otherWorker.speaker);
  const execIdx = toolReel.events.findIndex((e) => e.kind === 'tool' && e.callId === 'call-1');
  const orphanIdx = toolReel.events.findIndex((e) => e.kind === 'tool' && e.callId === 'call-missing');
  check('an unmatched result follows the call already open', execIdx >= 0 && orphanIdx > execIdx, `${execIdx} ${orphanIdx}`);
  const agentExport = exportSession({ title: 'T', agent: 'codex', id, models: {}, firstTs: 0 }, toolReel.events, 'md');
  check('export names the agent speaker', agentExport.content.includes('**worker → root**') && agentExport.content.includes('agent said hello'));
  check('an empty ledger stays $0', sumPriced([]) === 0 && sumPriced([0]) === 0);
  check('an unpriced ledger stays unknown', sumPriced([null]) === null && sumPriced([1.5, null]) === 1.5);
  const toolHits = await search('zztoolneedlephrase', new Map([
    [id, { id, agent: 'codex', title: 'quiet', projectPath: '/tmp/proj', lastTs: 3, filePath: toolFile }],
  ]), 50, { roots: [DIR] });
  const toolSnip = (toolHits.find((h) => h.sessionId === id) || { snippets: [] }).snippets.map((s) => s.snippet).join(' ');
  check('codex tool output is searchable', toolSnip.includes('ok') && !toolSnip.includes('hidden'), toolSnip);

  const oldFile = write(`rollout-2025-06-01T00-00-00-${UUID2}.jsonl`, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old prompt' }] },
    { type: 'function_call', name: 'shell', call_id: 'old-1', arguments: 'pwd' },
    { type: 'function_call_output', call_id: 'old-1', output: 'home' },
  ]);
  const oldMeta = await extractCodexMeta(oldFile);
  const oldReel = await parseCodexSession(oldFile);
  const oldTool = oldReel.events.find((e) => e.kind === 'tool');
  const emptyFile = write(`rollout-2026-03-04T00-00-00-${id}.jsonl`, [
    env('session_meta', { id, cwd: '/tmp/proj' }, '2026-03-04T00:00:00.000Z'),
    env('response_item', { type: 'function_call', name: 'exec', call_id: 'call-empty', arguments: 'true' }, '2026-03-04T00:00:01.000Z'),
    env('response_item', { type: 'function_call_output', call_id: 'call-empty', output: '' }, '2026-03-04T00:00:02.000Z'),
    env('response_item', { type: 'function_call', name: 'exec', call_id: 'call-arr', arguments: 'true' }, '2026-03-04T00:00:03.000Z'),
    env('response_item', { type: 'function_call_output', call_id: 'call-arr', output: [] }, '2026-03-04T00:00:04.000Z'),
    env('response_item', { type: 'function_call', name: 'exec', call_id: 'call-part', arguments: 'true' }, '2026-03-04T00:00:05.000Z'),
    env('response_item', { type: 'function_call_output', call_id: 'call-part', output: [{ type: 'input_text', text: '' }] }, '2026-03-04T00:00:06.000Z'),
    env('response_item', { type: 'function_call', name: 'exec', call_id: 'call-obj', arguments: 'true' }, '2026-03-04T00:00:07.000Z'),
    env('response_item', { type: 'function_call_output', call_id: 'call-obj', output: { text: '' } }, '2026-03-04T00:00:08.000Z'),
    env('response_item', { type: 'function_call', name: 'exec', call_id: 'call-img', arguments: 'true' }, '2026-03-04T00:00:09.000Z'),
    env('response_item', { type: 'function_call_output', call_id: 'call-img', output: [{ type: 'input_image', image_url: 'data:image/png;base64,aaaa' }] }, '2026-03-04T00:00:10.000Z'),
    env('response_item', { type: 'function_call', name: 'exec', call_id: 'call-none', arguments: 'true' }, '2026-03-04T00:00:11.000Z'),
    env('response_item', { type: 'function_call_output', call_id: 'call-none', output: null }, '2026-03-04T00:00:12.000Z'),
  ]);
  const emptyReel = await parseCodexSession(emptyFile);
  const byCall = (callId) => emptyReel.events.find((e) => e.callId === callId);
  const emptyTool = byCall('call-empty');
  check('an empty tool output is a result', !!emptyTool && emptyTool.result === '', JSON.stringify(emptyTool && emptyTool.result));
  check('an empty output container is a result',
    ['call-arr', 'call-part', 'call-obj', 'call-img'].every((cid) => byCall(cid) && byCall(cid).result === ''),
    ['call-arr', 'call-part', 'call-obj', 'call-img'].map((cid) => byCall(cid) && byCall(cid).result).join(','));
  check('a missing tool output is not a result', byCall('call-none') && byCall('call-none').result === null);
  const emptyExport = exportSession({ title: 'T', agent: 'codex', id, models: {}, firstTs: 0 }, emptyReel.events, 'md');
  check('export keeps an empty tool result', emptyExport.content.includes('(empty)'));
  const imageEv = [{
    kind: 'tool', toolName: 'look', toolSummary: '', input: '{}', result: '',
    resultImages: [{ mediaType: 'image/png', data: 'aaaa' }],
  }];
  const imageMeta = { title: 'T', agent: 'claude', id, models: {}, firstTs: 0 };
  const imageMd = exportSession(imageMeta, imageEv, 'md');
  const imageHtml = exportSession(imageMeta, imageEv, 'html');
  check('an image result is not labeled empty',
    !imageMd.content.includes('(empty)') && imageMd.content.includes('1 image')
      && !imageHtml.content.includes('(empty)') && imageHtml.content.includes('<img'));

  check('a 2025 rollout tool call keeps its result',
    oldMeta.toolCalls === 1 && oldTool && oldTool.toolName === 'shell' && oldTool.result === 'home',
    String(oldMeta.toolCalls));

  const longSummary = 'g'.repeat(180);
  const grokToolDir = path.join(DIR, 'grok-tools', id);
  fs.mkdirSync(grokToolDir, { recursive: true });
  fs.writeFileSync(path.join(grokToolDir, 'summary.json'), JSON.stringify({
    info: { id, cwd: '/tmp/proj' },
    session_summary: longSummary,
    created_at: '2026-02-02T00:00:00.000Z',
    updated_at: '2026-02-02T01:00:00.000Z',
  }));
  fs.writeFileSync(path.join(grokToolDir, 'usage.json'), JSON.stringify({ session: {} }));
  const grokChat = [
    { type: 'user', content: [{ type: 'text', text: 'please run it' }] },
    { type: 'assistant', synthetic_reason: 'startup', content: 'synthetic says hi', tool_calls: [{ id: 'syn', name: 'hidden_tool', arguments: 'nope' }] },
    { type: 'tool_result', synthetic_reason: 'startup', tool_call_id: 'syn', content: 'synthetic out' },
    { type: 'assistant', content: '', tool_calls: [{ id: 't1', name: 'run_terminal_command', arguments: 'zzgrokcmd' }] },
    { type: 'tool_result', tool_call_id: 't1', content: 'zzgrokout' },
  ].map((o) => JSON.stringify(o)).join('\n');
  fs.writeFileSync(path.join(grokToolDir, 'chat_history.jsonl'), grokChat);
  const grokToolMeta = await extractGrokMeta({
    id, dir: grokToolDir,
    chatPath: path.join(grokToolDir, 'chat_history.jsonl'),
    summaryPath: path.join(grokToolDir, 'summary.json'),
    usagePath: path.join(grokToolDir, 'usage.json'),
    project: '-tmp-proj', projectPath: '/tmp/proj',
  });
  check('a grok tool call is one run under its own name',
    grokToolMeta.toolCalls === 1 && grokToolMeta.tools.run_terminal_command === 1,
    JSON.stringify(grokToolMeta.tools));
  check('a long grok summary is cut to the card width', grokToolMeta.title.length === 140, String(grokToolMeta.title.length));
  const grokReel = await parseGrokSession(path.join(grokToolDir, 'chat_history.jsonl'));
  const grokTool = grokReel.events.find((e) => e.kind === 'tool');
  check('grok tool name, command, and result share one event',
    grokReel.events.filter((e) => e.kind === 'tool').length === 1
      && grokTool.toolName === 'run_terminal_command'
      && grokTool.input === 'zzgrokcmd'
      && grokTool.result === 'zzgrokout');
  check('a grok command is searchable text',
    grokDisplayText({ type: 'assistant', content: '', tool_calls: [{ name: 'run_terminal_command', arguments: 'zzgrokcmd' }] }).text.includes('zzgrokcmd'));
  check('a synthetic grok line stays off the reel',
    !grokReel.events.some((e) => (e.text || '').includes('synthetic') || e.toolName === 'hidden_tool'));
  fs.appendFileSync(path.join(grokToolDir, 'chat_history.jsonl'),
    '\n{"type":"tool_result","tool_call_id":"t1","content":"' + 'x'.repeat(2_000_100) + '"}\n');
  const grokBig = await extractGrokMeta({
    id, dir: grokToolDir,
    chatPath: path.join(grokToolDir, 'chat_history.jsonl'),
    summaryPath: path.join(grokToolDir, 'summary.json'),
    usagePath: path.join(grokToolDir, 'usage.json'),
    project: '-tmp-proj', projectPath: '/tmp/proj',
  });
  check('an oversized result is not a second run', grokBig.toolCalls === 1, String(grokBig.toolCalls));
  fs.appendFileSync(path.join(grokToolDir, 'chat_history.jsonl'),
    '\n' + JSON.stringify({
      type: 'assistant',
      content: 'synthetic_reason is only a word here ' + 'y'.repeat(2_000_100),
    }) + '\n' + JSON.stringify({
      type: 'assistant',
      synthetic_reason: 'startup',
      content: 'z'.repeat(2_000_100),
    }) + '\n' + JSON.stringify({ type: 'tool_result', tool_call_id: 'missing', content: '' }) + '\n');
  const grokHuge = await extractGrokMeta({
    id, dir: grokToolDir,
    chatPath: path.join(grokToolDir, 'chat_history.jsonl'),
    summaryPath: path.join(grokToolDir, 'summary.json'),
    usagePath: path.join(grokToolDir, 'usage.json'),
    project: '-tmp-proj', projectPath: '/tmp/proj',
  });
  check('a huge line is counted from its fields',
    grokHuge.assistantMsgs === 1 && grokHuge.toolCalls === 2,
    JSON.stringify({ a: grokHuge.assistantMsgs, t: grokHuge.toolCalls }));
  const grokHugeReel = await parseGrokSession(path.join(grokToolDir, 'chat_history.jsonl'));
  const grokEmpty = grokHugeReel.events.find((e) => e.kind === 'tool' && e.callId === 'missing');
  const hugeText = grokHugeReel.events.map((e) => e.text || '').join('\n');
  check('a huge real line stays on the reel and a synthetic one does not',
    hugeText.includes('only a word here') && !hugeText.includes('zzzzzzzzzz'));
  check('an empty grok result still shows', !!grokEmpty && grokEmpty.result === '', JSON.stringify(grokEmpty && grokEmpty.result));

  const splitFile = path.join(DIR, 'split-char.jsonl');
  fs.writeFileSync(splitFile, 'hi 😀 there\nend 😀');
  const splitLines = [];
  await forEachLine(splitFile, (line) => { splitLines.push(line); }, { highWaterMark: 3 });
  check('a character split across reads stays whole',
    splitLines.length === 2 && splitLines[0] === 'hi 😀 there' && splitLines[1] === 'end 😀',
    JSON.stringify(splitLines));

  if (fail) process.exit(1);
})().catch((err) => { console.error(err); process.exit(1); });
