// Self-check: node test.js [transcript.jsonl]   (with a path, also replays a real transcript)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createModel, apply, timeScale, stackRows, category, endOf, isRunning, laneEnd, laneRunning, isWaiting, busBursts, timelapseSpeed } = require('./model');
const { tail, NAME, slim, INPUT_CHARS } = require('./server');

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

// Waiting for the user: opens at end_turn, an interrupt or a question, closes at the next prompt, answer or main-lane message.
const w = createModel();
const ended = (s, id, content) => { const e = assistant(s, id, content); e.o.message.stop_reason = 'end_turn'; return e; };
const prompt = (s) => ({ src: 'main', o: { type: 'user', timestamp: at(s), origin: { kind: 'human' }, message: { content: 'go' } } });
apply(w, ended(1, 'e1', [{ type: 'text', text: 'done' }]));
apply(w, ended(2, 'e1', [{ type: 'text', text: 'and more' }])); // same message, split over two lines
apply(w, { src: 'x', o: { type: 'assistant', timestamp: at(3), message: { id: 's1', model: 'claude-x', usage, stop_reason: 'end_turn', content: [] } } });
assert.deepEqual(w.waits, [{ from: Date.parse(at(1)), to: null }], 'one wait for a split message; subagents never wait');
assert.ok(isWaiting(w, Date.parse(at(5))) && !isWaiting(w, Date.parse(at(0))));
apply(w, prompt(6));
assert.equal(w.waits[0].to, Date.parse(at(6)));
assert.ok(!isWaiting(w, Date.parse(at(6))));
apply(w, assistant(7, 'e2', [{ type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [] } }]));
assert.ok(isWaiting(w, Date.parse(at(8))));
apply(w, { src: 'main', o: { type: 'user', timestamp: at(9), message: { content: [{ type: 'tool_result', tool_use_id: 'q', content: 'answered' }] } } });
assert.equal(w.waits[1].to, Date.parse(at(9)), 'a question waits until its answer');
apply(w, assistant(10, 'e3', [{ type: 'tool_use', id: 'r', name: 'Bash', input: { command: 'rm -rf x' } }]));
apply(w, { src: 'main', o: { type: 'user', timestamp: at(11), message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } } });
assert.ok(isWaiting(w, Date.parse(at(12))), 'an interrupt hands the turn back');
apply(w, { src: 'main', o: { type: 'attachment', timestamp: at(13), attachment: { type: 'queued_command', prompt: 'now', origin: { kind: 'human' } } } });
assert.equal(w.waits[2].to, Date.parse(at(13)), 'a queued prompt ends the wait');
apply(w, ended(14, 'e4', []));
apply(w, assistant(15, 'e5', [])); // a later main-lane message (no prompt seen) still ends it
assert.deepEqual(w.waits.map((x) => x.to - x.from), [5000, 2000, 2000, 1000]);

// Denials are errors too, told apart from plain failures by the refusal text.
const d = createModel();
const denials = ["The user doesn't want to proceed with this tool use. The tool use was rejected", 'Permission for this action was denied by the classifier',
  'PreToolUse:mcp__x-y__z hook error: [guard.sh]: Blocked: /etc', 'Exit code 1 boom'];
denials.forEach((text, i) => {
  apply(d, assistant(i, 'd' + i, [{ type: 'tool_use', id: 'c' + i, name: 'Bash', input: { command: 'x' } }]));
  apply(d, { src: 'main', o: { type: 'user', timestamp: at(i), message: { content: [{ type: 'tool_result', tool_use_id: 'c' + i, is_error: true, content: [{ type: 'text', text }] }] } } });
});
assert.deepEqual([...d.calls.values()].map((c) => [c.error, c.denied]), [[true, true], [true, true], [true, true], [true, false]]);
assert.equal(m.calls.get('t1').denied, false, 'a successful call is not denied');

// A compaction is recorded; the summary that follows it is not a prompt.
const k = createModel();
apply(k, { src: 'main', o: { type: 'system', subtype: 'compact_boundary', timestamp: at(30), compactMetadata: { trigger: 'auto', preTokens: 367076, postTokens: 60411 } } });
apply(k, { src: 'main', o: { type: 'user', timestamp: at(31), isCompactSummary: true, message: { content: 'This session is being continued...' } } });
assert.deepEqual(k.compactions, [{ t: Date.parse(at(30)), lane: 'main', trigger: 'auto', pre: 367076, post: 60411 }]);
assert.equal(k.prompts.length, 0);
assert.equal(k.last, Date.parse(at(31)));

// A workflow run's agents come by bus: its first burst always, a later burst only when several start together.
const bursts = busBursts([[63000, 'e'], [0, 'a'], [2000, 'b'], [4500, 'c'], [30000, 'd'], [60000, 'f'], [61000, 'g']]);
assert.deepEqual(bursts, [{ t: 0, until: 4500, keys: ['a', 'b', 'c'] }, { t: 60000, until: 63000, keys: ['f', 'g', 'e'] }]);
assert.deepEqual(busBursts([[9000, 'solo']]), [{ t: 9000, until: 9000, keys: ['solo'] }], 'a run starting with one agent still gets its bus');

// A timelapse speed plays the events in about the asked wall time, counting a long idle gap as 700 ms.
const day = Array.from({ length: 500 }, (_, i) => i * 1000 + (i >= 250 ? 8 * 3600000 : 0)); // two busy stretches, an 8 h night between
const sp = timelapseSpeed(day, 1000);
assert.ok(sp > 1600 && sp < 1720, `speed ${sp}`); // the night is cut to 700 ms, so 498 one-second gaps get 300 ms: about 1660x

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

// The slim (today) stream gives model.js the same results, prompts, waits and usage; only long inputs are clipped.
const fat = [
  { src: 'main', o: { type: 'user', timestamp: at(0), uuid: 'u', cwd: '/x', origin: { kind: 'human' }, message: { role: 'user', content: 'hi' } } },
  { src: 'main', o: { type: 'assistant', timestamp: at(1), uuid: 'v', message: { id: 'f1', model: 'claude-x', stop_reason: 'tool_use', usage: { ...usage, server_tool_use: {} },
    content: [{ type: 'thinking', thinking: 'x'.repeat(9000), signature: 'sig' }, { type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: '/a', content: 'y'.repeat(50000) } }] } } },
  { src: 'main', o: { type: 'user', timestamp: at(2), message: { content: [{ type: 'tool_result', tool_use_id: 'w1', is_error: true,
    content: [{ type: 'text', text: 'PreToolUse:Write hook error: Blocked: ' + 'z'.repeat(9000) }, { type: 'image', source: { data: 'A'.repeat(500000) } }] }] } } },
  { src: 'main', o: { type: 'system', subtype: 'compact_boundary', timestamp: at(3), compactMetadata: { trigger: 'manual', preTokens: 9, postTokens: 1 } } },
  { src: 'main', o: { type: 'assistant', timestamp: at(4), message: { id: 'f2', model: 'claude-x', stop_reason: 'end_turn', usage, content: [{ type: 'text', text: 'done' }] } } },
];
const full = createModel(), thin = createModel();
for (const ev of fat) { apply(full, structuredClone(ev)); apply(thin, slim(structuredClone(ev))); }
const sameParts = (x) => JSON.stringify([[...x.calls.values()].map((c) => ({ ...c, input: undefined })), x.prompts, x.replies, [...x.usage], x.waits, x.compactions, x.last]);
assert.equal(sameParts(thin), sameParts(full));
assert.equal(thin.calls.get('w1').input.content.length, INPUT_CHARS + 1); // clipped, plus the ellipsis
assert.ok(JSON.stringify(slim(structuredClone(fat[2]))).length < 5000, 'a screenshot result shrinks to its text');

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
  const real = createModel(), realThin = createModel();
  for (const l of fs.readFileSync(process.argv[2], 'utf8').split('\n')) {
    if (!l) continue;
    const o = JSON.parse(l);
    if (['user', 'assistant', 'custom-title'].includes(o.type) || (o.type === 'attachment' && o.attachment.type === 'queued_command')
      || o.subtype === 'compact_boundary') { apply(realThin, slim({ src: 'main', o: structuredClone(o) })); apply(real, { src: 'main', o }); }
  }
  for (const c of real.calls.values()) {
    assert.ok(Number.isFinite(c.start), c.id);
    if (c.end != null) assert.ok(c.end >= c.start, c.id);
  }
  assert.equal(sameParts(realThin), sameParts(real), 'the slim stream changes nothing the model keeps but inputs');
  const errors = [...real.calls.values()].filter((c) => c.error), denied = errors.filter((c) => c.denied).length;
  console.log(`replayed: ${real.calls.size} calls, ${real.prompts.length} prompts, ${real.files.size} files, title ${JSON.stringify(real.title)}`);
  console.log(`  ${real.waits.length} waits, ${real.compactions.length} compactions, ${errors.length} errors of which ${denied} denied`);
}
console.log('ok');
