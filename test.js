// Self-check: node test.js [transcript.jsonl]   (with a path, also replays a real transcript)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createModel, apply, timeScale, stackRows, category, endOf, isRunning, laneEnd, laneRunning } = require('./model');
const { tail, NAME } = require('./server');

const at = (s) => `2026-12-11T10:00:${String(s).padStart(2, '0')}.000Z`;
const usage = { input_tokens: 2, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500, output_tokens: 40 };
const assistant = (s, id, content) => ({ src: 'main', o: { type: 'assistant', timestamp: at(s), message: { id, model: 'claude-x', usage, content } } });

// A prompt, a tool call, its result, a reply.
const m = createModel();
apply(m, { src: 'main', o: { type: 'user', timestamp: at(0), origin: { kind: 'human' }, message: { content: 'hi' } } });
apply(m, assistant(1, 'msg1', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a.dart' } }]));
apply(m, assistant(1, 'msg1', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ls' } }]));
apply(m, { src: 'main', o: { type: 'user', timestamp: at(4), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }] }] } } });
apply(m, { src: 'main', o: { type: 'user', timestamp: at(5), message: { content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'boom' }] } } });
apply(m, assistant(6, 'msg2', [{ type: 'text', text: 'done' }]));
assert.equal(m.prompts.length, 1);
assert.equal(m.calls.get('t1').end - m.calls.get('t1').start, 3000);
assert.equal(m.calls.get('t1').result, 'ok');
assert.equal(m.calls.get('t2').error, true);
assert.equal(m.usage.size, 2, 'one usage entry per API message, not per line');
assert.deepEqual(m.files.get('/a.dart'), { read: 1, edit: 0 });
assert.equal(m.model, 'claude-x');
assert.equal(category('mcp__atlassian__getJiraIssue'), 'mcp');
assert.equal(category('Edit'), 'edit');

// A call with no result is closed (as lost) by the next message in its lane, not left running forever.
apply(m, assistant(7, 'msg3', [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'sleep 9' } }]));
const t3 = m.calls.get('t3');
const last = Date.parse(at(7));
assert.ok(isRunning(m, t3, last + 1000), 'open call in a live session is running');
assert.ok(!isRunning(m, t3, last + 3600000), 'an hour of silence means the session stopped');
assert.equal(endOf(m, t3, last + 3600000), last, 'a stopped session draws the bar to its last activity');
apply(m, { src: 'main', o: { type: 'user', timestamp: at(9), origin: { kind: 'human' }, message: { content: 'stop' } } });
assert.equal(t3.lost, true);
assert.equal(t3.end, Date.parse(at(9)));
assert.equal(m.calls.get('t1').lost, false, 'finished calls are untouched');

// A prompt typed mid-turn arrives only as a queued_command attachment; it counts, and doesn't close running calls.
apply(m, assistant(10, 'msg4', [{ type: 'tool_use', id: 't4', name: 'Read', input: { file_path: '/b.dart' } }]));
apply(m, { src: 'main', o: { type: 'attachment', timestamp: at(11), attachment: { type: 'queued_command', prompt: 'also do X', origin: { kind: 'human' } } } });
assert.equal(m.prompts[m.prompts.length - 1].text, 'also do X');
assert.equal(m.calls.get('t4').end, null);

// A synthetic message (API error) has zero usage and must not count as a context reading.
const before = m.usage.size;
apply(m, { src: 'main', o: { type: 'assistant', timestamp: at(12), message: { id: 'syn', model: '<synthetic>', usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }, content: [{ type: 'text', text: 'API Error' }] } } });
assert.equal(m.usage.size, before);

// A background agent's Agent call returns at launch; the lane runs until its task notification.
const b = createModel();
apply(b, assistant(20, 'm1', [{ type: 'tool_use', id: 'ag', name: 'Agent', input: { description: 'look' } }]));
apply(b, { src: 'main', o: { type: 'user', timestamp: at(21), message: { content: [{ type: 'tool_result', tool_use_id: 'ag', content: 'Async agent launched successfully' }] } } });
apply(b, { src: 'x1', meta: { toolUseId: 'ag', requestShape: 'background', agentType: 'Explore' } });
apply(b, { src: 'x1', o: { type: 'assistant', timestamp: at(30), message: { id: 'm2', model: 'claude-x', usage, content: [{ type: 'text', text: 'working' }] } } });
const bl = b.lanes.get('x1'), live = Date.parse(at(31));
assert.ok(laneRunning(b, bl, live), 'still running after its Agent call returned');
assert.equal(laneEnd(b, bl, live), live);
apply(b, { src: 'main', o: { type: 'attachment', timestamp: at(40), attachment: { type: 'queued_command', prompt: '<task-notification>\n<tool-use-id>ag</tool-use-id>\n</task-notification>', origin: { kind: 'task-notification' } } } });
assert.ok(!laneRunning(b, bl, Date.parse(at(41))));
assert.equal(laneEnd(b, bl, Date.parse(at(41))), Date.parse(at(40)));
assert.equal(b.prompts.length, 0, 'a task notification is not a prompt');

// A workflow agent has no parent call: it runs until the run's journal says done, then ends at its last line.
apply(b, { src: 'w1', meta: { inWorkflowRun: true, workflowRun: 'wf_x', description: 'review:parser', workflowPhase: 'Review' } });
apply(b, { src: 'w1', o: { type: 'assistant', timestamp: at(42), message: { id: 'm3', model: 'claude-x', usage, content: [{ type: 'text', text: 'looking' }] } } });
const wl = b.lanes.get('w1');
assert.ok(laneRunning(b, wl, Date.parse(at(50))));
apply(b, { src: 'w1', done: true });
assert.equal(laneEnd(b, wl, Date.parse(at(50))), Date.parse(at(42)));
assert.ok(!laneRunning(b, wl, Date.parse(at(50))));

// Parallel calls land on different rows; a later call reuses a free row.
assert.deepEqual(stackRows([{ start: 0, end: 10 }, { start: 5, end: 8 }, { start: 11, end: 12 }], (c) => c.end), [0, 1, 0]);

// Idle gap of an hour shrinks to the gap width; x stays monotonic and inside the width.
const H = 3600000;
const sc = timeScale([[0, 10000], [H, H + 10000]], 1000);
assert.equal(sc.gaps.length, 1);
assert.equal(sc.x(0), 0);
assert.ok(Math.abs(sc.x(H + 10000) - 1000) < 1e-9);
const xs = [0, 5000, 10000, H / 2, H, H + 10000].map(sc.x);
assert.deepEqual(xs, [...xs].sort((a, b) => a - b));
assert.ok(sc.x(10000) < sc.x(H / 2) && sc.x(H / 2) < sc.x(H), 'a time inside a gap falls inside the gap');
assert.throws(() => timeScale([], 100));

// Paths can't climb out of ~/.claude/projects.
for (const bad of ['..', '.', '../x', 'a/b', '']) assert.ok(!NAME.test(bad), bad);
assert.ok(NAME.test('-Users-me-Development-my-app') && NAME.test('0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d'));

// tail() never emits a half-written line, even when the cut is inside a multi-byte character.
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cviz-')), 't.jsonl');
const got = [];
const poll = tail(file, (l) => got.push(l));
poll(); // file missing: no-op
const line = Buffer.from('{"t":"blåbær"}\n');
const cut = line.indexOf(Buffer.from('å')) + 1; // between the two bytes of å
fs.writeFileSync(file, line.subarray(0, cut));
poll();
assert.deepEqual(got, []);
fs.appendFileSync(file, Buffer.concat([line.subarray(cut), Buffer.from('{"n":2}\n')]));
poll();
assert.deepEqual(got, ['{"t":"blåbær"}', '{"n":2}']);

// A file bigger than one read slice streams over several polls without losing or splitting a line.
const big = path.join(path.dirname(file), 'big.jsonl');
const row = '{"pad":"' + 'ø'.repeat(500) + '"}\n';
fs.writeFileSync(big, row.repeat(20000)); // ~20 MB, several 8 MB slices, slices cut inside ø
const rows = [];
const pollBig = tail(big, (l) => rows.push(l));
let polls = 1;
while (pollBig()) polls++;
assert.ok(polls >= 3, `read in slices (${polls} polls)`);
assert.equal(rows.length, 20000);
assert.ok(rows.every((r) => r === row.trimEnd()));

// Optional: replay a real transcript and check every call is well-formed.
if (process.argv[2]) {
  const real = createModel();
  for (const l of fs.readFileSync(process.argv[2], 'utf8').split('\n')) {
    if (!l) continue;
    const o = JSON.parse(l);
    if (['user', 'assistant', 'custom-title'].includes(o.type) || (o.type === 'attachment' && o.attachment.type === 'queued_command')) apply(real, { src: 'main', o });
  }
  for (const c of real.calls.values()) {
    assert.ok(Number.isFinite(c.start), c.id);
    if (c.end != null) assert.ok(c.end >= c.start, c.id);
  }
  console.log(`replayed: ${real.calls.size} calls, ${real.prompts.length} prompts, ${real.files.size} files, title ${JSON.stringify(real.title)}`);
}
console.log('ok');
