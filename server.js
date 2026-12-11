#!/usr/bin/env node
// Live viewer for Claude Code session transcripts (~/.claude/projects/*/*.jsonl).
// Run: node server.js [port]   then open http://localhost:4777
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { blockText, RESULT_CHARS } = require('./model');

const ROOT = path.join(os.homedir(), '.claude', 'projects');
const PORT = Number(process.argv[2] || 4777);
const NAME = /^[\w-][\w.-]*$/; // a project folder or session id, never "." or ".."
const KEEP = new Set(['user', 'assistant', 'custom-title', 'attachment', 'system']);
const PAGES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/play': ['play.html', 'text/html; charset=utf-8'],
  '/model.js': ['model.js', 'text/javascript; charset=utf-8'],
  '/client.js': ['client.js', 'text/javascript; charset=utf-8'],
};

// Every session transcript, newest first.
function scanSessions() {
  const out = [];
  for (const project of fs.readdirSync(ROOT)) {
    const dir = path.join(ROOT, project);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.jsonl')) out.push({ project, id: f.slice(0, -6), mtime: fs.statSync(path.join(dir, f)).mtimeMs });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

function listSessions() {
  return scanSessions().slice(0, 40).map((s) => {
    const titleFile = path.join(ROOT, s.project, s.id, 'custom-title.json');
    return { ...s, title: fs.existsSync(titleFile) ? JSON.parse(fs.readFileSync(titleFile, 'utf8')).customTitle : null };
  });
}

const CHUNK = 8 << 20; // bytes read per poll, so a 500 MB transcript streams in slices instead of one giant string
const BACKLOG = 4 << 20; // stop reading while this much is still queued for the browser

// Returns a poll function that calls onLine for each complete line in the next slice of the file,
// and returns true while more is left to read. Splits on bytes, one line at a time, so a multi-byte
// character cut by a half-written line is never decoded early.
function tail(file, onLine) {
  let offset = 0;
  let rest = Buffer.alloc(0);
  return () => {
    if (!fs.existsSync(file)) return false;
    const size = fs.statSync(file).size;
    if (size <= offset) return false;
    const chunk = Buffer.alloc(Math.min(size - offset, CHUNK));
    const fd = fs.openSync(file, 'r');
    fs.readSync(fd, chunk, 0, chunk.length, offset);
    fs.closeSync(fd);
    offset += chunk.length;
    const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let start = 0;
    for (let i = buf.indexOf(0x0a); i !== -1; start = i + 1, i = buf.indexOf(0x0a, start)) {
      if (i > start) onLine(buf.toString('utf8', start, i));
    }
    rest = Buffer.from(buf.subarray(start));
    return offset < size;
  };
}

const ACTIVE_MS = 30 * 60000; // "all sessions" follows every session written to in the last 30 minutes

// Follows one session: its transcript, its subagents, and the agents and journal of each workflow run.
// Every event carries the session id in `s`. Returns a poll function that reads while budget() allows.
function follow(base, sid, send) {
  const tails = new Map();
  const watch = (file, onLine) => tails.set(file, tail(file, (line) => {
    let o;
    try { o = JSON.parse(line); } catch (e) { console.error(`skipping unreadable line in ${file}: ${e.message}`); return; }
    onLine(o);
  }));
  const watchTranscript = (file, src) => watch(file, (o) => {
    if (!KEEP.has(o.type)) return;
    if (o.type === 'attachment' && o.attachment.type !== 'queued_command') return; // only queued prompts and task notifications
    if (o.type === 'system') {
      if (o.subtype !== 'compact_boundary') return;
      const c = o.compactMetadata; // also holds uuid lists of every preserved message, often hundreds of KB
      o = { type: o.type, subtype: o.subtype, timestamp: o.timestamp, compactMetadata: { trigger: c.trigger, preTokens: c.preTokens, postTokens: c.postTokens } };
    }
    delete o.toolUseResult; // duplicate of message.content
    send({ s: sid, src, o });
  });
  // Agents appear once their meta file exists; the meta goes out before any of the agent's lines.
  const watchAgents = (dir, extra) => {
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/^agent-(\w+)\.jsonl$/);
      const file = path.join(dir, f);
      const metaFile = path.join(dir, `agent-${m && m[1]}.meta.json`);
      if (!m || tails.has(file) || !fs.existsSync(metaFile)) continue;
      send({ s: sid, src: m[1], meta: { ...JSON.parse(fs.readFileSync(metaFile, 'utf8')), ...extra } });
      watchTranscript(file, m[1]);
    }
  };
  watchTranscript(base + '.jsonl', 'main');
  const subDir = path.join(base, 'subagents');
  const wfDir = path.join(subDir, 'workflows');
  return (budget) => {
    if (fs.existsSync(subDir)) watchAgents(subDir, {});
    if (fs.existsSync(wfDir)) {
      for (const run of fs.readdirSync(wfDir)) {
        const runDir = path.join(wfDir, run);
        if (!fs.statSync(runDir).isDirectory()) continue;
        watchAgents(runDir, { workflowRun: run });
        // The journal's "result" or "failed" line is the only record that a workflow agent ended (it has no parent tool call).
        const journal = path.join(runDir, 'journal.jsonl');
        if (!tails.has(journal) && fs.existsSync(journal)) {
          watch(journal, (o) => { if ((o.type === 'result' || o.type === 'failed') && o.agentId) send({ s: sid, src: o.agentId, done: true }); });
        }
      }
    }
    for (const poll of tails.values()) while (budget() && poll()) { /* read the next slice */ }
    return budget(); // still under budget: every tail stopped because it reached the end
  };
}

const INPUT_CHARS = 4000; // a tool input string longer than this (file contents, scripts) is clipped in a slim stream, like results

// Shrinks an event to the fields model.js reads: results as their clipped text (screenshots become "[image]"),
// no thinking, long input strings clipped, and none of the line's bookkeeping (uuids, cwd, usage details, classifier
// context). A whole day of sessions is ~170 MB of events without this. A field model.js starts reading must be kept here too.
function slim(ev) {
  if (!ev.o) return ev;
  const { type, timestamp, origin, attachment, customTitle, subtype, compactMetadata, message } = ev.o;
  ev.o = { type, timestamp, origin, attachment, customTitle, subtype, compactMetadata };
  if (!message) return ev;
  const u = message.usage;
  ev.o.message = {
    id: message.id,
    model: message.model,
    stop_reason: message.stop_reason,
    usage: u && { input_tokens: u.input_tokens, cache_read_input_tokens: u.cache_read_input_tokens, cache_creation_input_tokens: u.cache_creation_input_tokens, output_tokens: u.output_tokens },
    content: !Array.isArray(message.content) ? message.content : message.content.filter((b) => b.type !== 'thinking').map((b) => {
      if (b.type === 'tool_result') return { ...b, content: blockText(b.content || '').slice(0, RESULT_CHARS) };
      if (b.type === 'image') return { type: 'image' }; // a pasted screenshot; model.js only shows "[image]"
      if (b.type !== 'tool_use') return b;
      // shortcut: only top-level strings are clipped, so a huge nested input (MultiEdit edits) still goes out whole; clip deeper if one shows up big.
      const input = Object.fromEntries(Object.entries(b.input).map(([k, v]) => [k, typeof v === 'string' && v.length > INPUT_CHARS ? v.slice(0, INPUT_CHARS) + '…' : v]));
      return { ...b, input };
    }),
  };
  return ev;
}

// sessions() lists the sessions to follow; it is asked again on every tick, so new ones join the stream.
function stream(req, res, sessions, slimmed = false) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (obj) => res.write('data: ' + JSON.stringify(slimmed ? slim(obj) : obj) + '\n\n');
  const budget = () => res.writableLength < BACKLOG;
  const followed = new Map();
  let loaded = false;
  const tick = () => {
    // A file can vanish or be half-written between two calls; log it and try again on the next tick.
    try {
      for (const s of sessions()) if (!followed.has(s.id)) followed.set(s.id, follow(path.join(ROOT, s.project, s.id), s.id, send));
      const drained = [...followed.values()].map((poll) => poll(budget)).every(Boolean);
      // Tell the page once the whole backlog is out, so it can choose live or replay on complete data.
      if (drained && !loaded) { loaded = true; send({ loaded: true }); }
    } catch (e) {
      console.error(e);
    }
  };
  tick();
  const timer = setInterval(tick, 500);
  res.on('drain', tick); // the browser caught up: keep streaming a big backlog without waiting for the timer
  req.on('close', () => clearInterval(timer));
}

function serveFile(res, name, type) {
  res.writeHead(200, { 'content-type': type });
  res.end(fs.readFileSync(path.join(__dirname, name)));
}

function handle(req, res) {
  // Only answer requests addressed to localhost, so another site can't read transcripts via DNS rebinding.
  if (req.headers.host !== `localhost:${PORT}` && req.headers.host !== `127.0.0.1:${PORT}`) {
    res.writeHead(403);
    return res.end();
  }
  const u = new URL(req.url, 'http://localhost');
  if (PAGES[u.pathname]) return serveFile(res, ...PAGES[u.pathname]);
  if (u.pathname === '/sessions') {
    let body;
    try { body = JSON.stringify(listSessions()); } catch (e) { console.error(e); res.writeHead(500); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(body);
  }
  if (u.pathname === '/events' && u.searchParams.get('all') === '1') {
    return stream(req, res, () => scanSessions().filter((s) => Date.now() - s.mtime < ACTIVE_MS), true);
  }
  if (u.pathname === '/events' && u.searchParams.get('today') === '1') {
    return stream(req, res, () => scanSessions().filter((s) => s.mtime >= new Date().setHours(0, 0, 0, 0)), true);
  }
  if (u.pathname === '/events') {
    const project = u.searchParams.get('project') || '';
    const id = u.searchParams.get('id') || '';
    if (!NAME.test(project) || !NAME.test(id)) { res.writeHead(400); return res.end(); }
    if (!fs.existsSync(path.join(ROOT, project, id + '.jsonl'))) { res.writeHead(404); return res.end(); }
    return stream(req, res, () => [{ project, id }]);
  }
  res.writeHead(404);
  res.end();
}

if (require.main === module) {
  http.createServer(handle).listen(PORT, '127.0.0.1', () => console.log(`claude-viz on http://localhost:${PORT}`));
}

module.exports = { tail, NAME, slim, INPUT_CHARS };
