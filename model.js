// Turns transcript events into a view model. Shared by index.html and test.js.
const CATEGORIES = [
  [/^(Read|Grep|Glob|LS)$/, 'read'],
  [/^(Edit|Write|MultiEdit|NotebookEdit)$/, 'edit'],
  [/^Bash$/, 'bash'],
  [/^(Agent|Task|Workflow)$/, 'agent'],
  [/^(WebFetch|WebSearch)$|Browser|chrome/, 'web'],
  [/^mcp__/, 'mcp'],
];
const RESULT_CHARS = 4000; // how much of a tool result a call keeps
const FILE_TOOLS = { Read: 'read', Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit' };
const ASKS_USER = new Set(['AskUserQuestion', 'ExitPlanMode']); // the turn pauses on these until their result
// A refusal by the user, the permission system, or a PreToolUse hook; any other is_error result is a plain failure.
const DENIED = /^The user doesn't want to proceed with this tool use|^Permission for this action was denied|^PreToolUse:\S+ hook error:[\s\S]*Blocked:/;

function category(name) {
  for (const [re, c] of CATEGORIES) if (re.test(name)) return c;
  return 'other';
}

function createModel() {
  return {
    title: null,
    model: null,
    lanes: new Map([['main', { id: 'main', meta: null, calls: [], last: 0, done: false }]]),
    calls: new Map(),
    prompts: [],
    replies: [],
    usage: new Map(), // message id -> { lane, t, out, ctx }
    notified: new Map(), // tool use id -> time its background task reported done
    files: new Map(), // path -> { read, edit }
    waits: [], // main lane waiting for the user: { from, to }, to null while still waiting
    compactions: [], // { t, lane, trigger, pre, post }
    last: 0,
  };
}

function lane(m, src) {
  if (!m.lanes.has(src)) m.lanes.set(src, { id: src, meta: null, calls: [], last: 0, done: false });
  return m.lanes.get(src);
}

function blockText(content) {
  if (typeof content === 'string') return content;
  return content.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n');
}

function apply(m, ev) {
  if (ev.meta) { lane(m, ev.src).meta = ev.meta; return; }
  if (ev.done) { lane(m, ev.src).done = true; return; } // a workflow agent finished (from the run's journal)
  const o = ev.o;
  if (o.type === 'custom-title') { m.title = o.customTitle; return; }
  const t = Date.parse(o.timestamp);
  m.last = Math.max(m.last, t);
  const L = lane(m, ev.src);
  L.last = Math.max(L.last, t);
  if (o.type === 'system') { // only compact_boundary lines reach the page
    const c = o.compactMetadata;
    m.compactions.push({ t, lane: ev.src, trigger: c.trigger, pre: c.preTokens, post: c.postTokens });
    return;
  }
  const main = ev.src === 'main';
  const origin = o.origin || (o.attachment && o.attachment.origin);
  if (origin && origin.kind === 'task-notification') {
    const id = blockText(o.type === 'attachment' ? o.attachment.prompt : o.message.content).match(/<tool-use-id>([^<]+)<\/tool-use-id>/);
    if (id) m.notified.set(id[1], t);
  }
  if (o.type === 'attachment') {
    // A prompt typed while Claude is mid-turn is stored only as a queued_command attachment, never as a user line.
    if (main && origin && origin.kind === 'human') { closeWait(m, t); m.prompts.push({ t, text: blockText(o.attachment.prompt) }); }
    return;
  }
  const content = o.message.content;

  if (o.type === 'assistant') {
    const msg = o.message;
    if (ev.src === 'main' && !msg.model.startsWith('<')) m.model = msg.model;
    const u = msg.usage;
    // One API message is split over several lines (one per block); keep the first time, the latest counts.
    const prev = m.usage.get(msg.id);
    // Claude only sends a new message once every result is in, so calls still open here never got one (interrupted).
    if (!prev) closeOpen(L, t);
    // Every line of a split message repeats its stop_reason, so only a new message ends a wait.
    if (main && !prev) closeWait(m, t);
    if (main && msg.stop_reason === 'end_turn') openWait(m, t);
    // Synthetic messages (API errors, "No response requested.") were never sent to the API and report zero usage.
    if (!msg.model.startsWith('<')) {
      m.usage.set(msg.id, {
        lane: ev.src,
        t: prev ? prev.t : t,
        out: u.output_tokens,
        ctx: u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens,
      });
    }
    for (const b of content) {
      if (b.type === 'text' && b.text.trim()) m.replies.push({ t, lane: ev.src, text: b.text });
      if (b.type !== 'tool_use') continue;
      const call = { id: b.id, lane: ev.src, name: b.name, cat: category(b.name), input: b.input, start: t, end: null, error: false, result: null };
      m.calls.set(b.id, call);
      L.calls.push(call);
      if (main && ASKS_USER.has(b.name)) openWait(m, t);
      const kind = FILE_TOOLS[b.name];
      const file = b.input.file_path || b.input.notebook_path;
      if (kind && file) {
        const f = m.files.get(file) || { read: 0, edit: 0 };
        f[kind]++;
        m.files.set(file, f);
      }
    }
    return;
  }

  // type === 'user'
  if (Array.isArray(content)) {
    for (const b of content) {
      if (b.type !== 'tool_result') continue;
      const call = m.calls.get(b.tool_use_id);
      if (!call) continue; // result of a call made before a compaction boundary we never saw
      call.end = t;
      call.lost = false;
      call.error = !!b.is_error;
      call.result = blockText(b.content || '').slice(0, RESULT_CHARS);
      call.denied = call.error && DENIED.test(call.result);
      if (main && ASKS_USER.has(call.name)) closeWait(m, t);
    }
    if (main && content.some((b) => b.type === 'text' && b.text.startsWith('[Request interrupted by user'))) openWait(m, t);
  }
  if (main && o.origin && o.origin.kind === 'human') {
    closeWait(m, t);
    closeOpen(L, t);
    m.prompts.push({ t, text: blockText(content) });
  }
}

function openWait(m, t) {
  const w = m.waits[m.waits.length - 1];
  if (!w || w.to != null) m.waits.push({ from: t, to: null });
}
function closeWait(m, t) {
  const w = m.waits[m.waits.length - 1];
  if (w && w.to == null) w.to = t;
}
// Scans from the newest wait, since the page mostly asks about recent times.
function isWaiting(m, t) {
  for (let i = m.waits.length - 1; i >= 0; i--) {
    const w = m.waits[i];
    if (w.from <= t) return w.to == null || t < w.to;
  }
  return false;
}

function closeOpen(lane, t) {
  for (const c of lane.calls) if (c.end == null && c.start <= t) { c.end = t; c.lost = true; }
}

// shortcut: a session silent for 15 min counts as stopped, so a tool that runs longer without any output shows as lost.
const LIVE_MS = 15 * 60000;
const isLive = (m, now) => now - m.last < LIVE_MS;
// Where a call's bar ends: its result, or now while the session is live, or the last activity once it went quiet.
const endOf = (m, c, now) => c.end ?? (isLive(m, now) ? now : m.last);
const isRunning = (m, c, now) => c.end == null && isLive(m, now);

// When a subagent lane ends (or would end, drawn up to now while it runs). A background agent's Agent call
// returns right at launch, so its end is the task notification; a foreground agent ends with its call;
// a workflow agent has no call of its own and ends with its last line once the run's journal says it is done.
function laneEnd(m, l, now) {
  const open = isLive(m, now) ? now : m.last;
  if (l.meta.inWorkflowRun) return l.done ? l.last : open;
  if (l.meta.requestShape === 'background') return m.notified.get(l.meta.toolUseId) ?? open;
  const parent = m.calls.get(l.meta.toolUseId);
  return parent ? endOf(m, parent, now) : open; // parent call fell before a compaction we never saw
}
const laneRunning = (m, l, now) => isLive(m, now) && laneEnd(m, l, now) === now;

function summary(call) {
  const i = call.input;
  const s = i.command || i.file_path || i.notebook_path || i.pattern || i.description || i.url || i.query || i.prompt
    || Object.values(i).find((v) => typeof v === 'string') || '';
  return String(s).split('\n')[0].slice(0, 140);
}

// Maps time to x. Idle stretches longer than gapMs shrink to gapPx, so a session spread over hours stays readable.
function timeScale(spans, width, gapMs = 60000, gapPx = 28) {
  const sorted = spans.map(([a, b]) => [a, Math.max(a, b)]).sort((p, q) => p[0] - q[0]);
  const segs = [];
  for (const [a, b] of sorted) {
    const last = segs[segs.length - 1];
    if (last && a - last[1] <= gapMs) last[1] = Math.max(last[1], b);
    else segs.push([a, b]);
  }
  if (!segs.length) throw new Error('timeScale needs at least one span');
  const gap = segs.length > 1 ? Math.min(gapPx, (width * 0.3) / (segs.length - 1)) : 0;
  const active = segs.reduce((n, [a, b]) => n + b - a, 0);
  const k = (width - gap * (segs.length - 1)) / Math.max(active, 1);
  const offs = [];
  let off = 0;
  for (const [a, b] of segs) { offs.push(off); off += (b - a) * k + gap; }
  const x = (t) => {
    let i = segs.length - 1;
    while (i > 0 && segs[i][0] > t) i--;
    const [a, b] = segs[i];
    if (t <= b || i === segs.length - 1) return offs[i] + (Math.min(Math.max(t, a), b) - a) * k;
    return offs[i] + (b - a) * k + gap * Math.min(1, (t - b) / (segs[i + 1][0] - b));
  };
  const gaps = segs.slice(1).map((s, i) => ({ x: offs[i + 1] - gap, w: gap, ms: s[0] - segs[i][1] }));
  return { x, gaps, active };
}

// Groups a workflow run's agents ([first start, key] each) into bursts: agents starting within BURST_MS of a burst's first
// ride one bus. The run's first burst always comes by bus; a later one only when several agents start together.
const BURST_MS = 5000;
function busBursts(starts) {
  const bursts = [];
  for (const [t, key] of starts.slice().sort((a, b) => a[0] - b[0])) {
    const b = bursts[bursts.length - 1];
    if (b && t - b.t <= BURST_MS) { b.until = t; b.keys.push(key); } else bursts.push({ t, until: t, keys: [key] });
  }
  return bursts.filter((b, i) => i === 0 || b.keys.length > 1);
}

// Replay pacing, shared with play.html: a gap between events that would last more than IDLE_MS of real time is cut to its last
// IDLE_MS - 800 ms.
const IDLE_MS = 1500;
// The replay speed that plays these sorted event times in about wallMs of real time, idle skips included.
function timelapseSpeed(times, wallMs) {
  const wall = (speed) => {
    let w = 0;
    for (let i = 1; i < times.length; i++) { const g = (times[i] - times[i - 1]) / speed; w += g > IDLE_MS ? IDLE_MS - 800 : g; }
    return w;
  };
  let lo = 1, hi = 1e6; // bisect on a log scale
  for (let i = 0; i < 30; i++) { const mid = Math.sqrt(lo * hi); if (wall(mid) > wallMs) lo = mid; else hi = mid; }
  return Math.round(hi);
}

// Assigns each call a row inside its lane so overlapping (parallel) calls don't hide each other.
function stackRows(calls, endAt) {
  const ends = [];
  return calls.map((c) => {
    let r = ends.findIndex((e) => e <= c.start);
    if (r < 0) r = ends.length;
    ends[r] = endAt(c);
    return r;
  });
}

if (typeof module !== 'undefined') module.exports = { createModel, apply, category, summary, timeScale, stackRows, endOf, isRunning, isLive, laneEnd, laneRunning, isWaiting, blockText, RESULT_CHARS, busBursts, IDLE_MS, timelapseSpeed };
