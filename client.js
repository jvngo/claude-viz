// Browser helpers shared by the timeline (index.html) and the playground (play.html).
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtDur = (ms) => ms < 1000 ? `${Math.round(ms)}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s`
  : ms < 3600000 ? `${Math.floor(ms / 60000)}m ${Math.round(ms % 60000 / 1000)}s` : `${Math.floor(ms / 3600000)}h ${Math.round(ms % 3600000 / 60000)}m`;
const fmtNum = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
const ago = (t) => fmtDur(Date.now() - t) + ' ago';

const ALL = '*'; // the "all active sessions" choice
const TODAY = 'today'; // every session written to since local midnight, slimmed by the server to fit a whole day

// Fills the session <select>: all active sessions first, then each session, newest first.
async function fillSessions(select) {
  const list = await (await fetch('/sessions')).json();
  select.innerHTML = `<option value="${ALL}">All active sessions (last 30 min)</option>` + list.map((s) =>
    `<option value="${esc(s.project + '/' + s.id)}">${esc((s.title || s.id.slice(0, 8)) + ' · ' + s.project.split('-').pop() + ' · ' + ago(s.mtime))}</option>`).join('');
  return list;
}

const ACTIVE_MS = 30 * 60000; // "active" in the all-sessions view: an event in the last 30 min

const sessionFromValue = (v) => { if (v === ALL || v === TODAY) return v; const [project, id] = v.split('/'); return { project, id }; };
const STREAMS = { [ALL]: '/events?all=1', [TODAY]: '/events?today=1' };

// The server replays every transcript on each (re)connect, so onReset must drop all models.
function openStream(s, { onReset, onEvent, onLoaded, onError }) {
  const es = new EventSource(STREAMS[s] || `/events?project=${encodeURIComponent(s.project)}&id=${encodeURIComponent(s.id)}`);
  es.onopen = onReset;
  es.onmessage = (e) => { const ev = JSON.parse(e.data); if (ev.loaded) onLoaded?.(); else onEvent(ev); };
  es.onerror = onError;
  return es;
}

// One model per session; every event names its session in ev.s.
function applyTo(models, ev) {
  if (!models.has(ev.s)) { const m = createModel(); m.sid = ev.s; models.set(ev.s, m); }
  apply(models.get(ev.s), ev);
}
const sessionTitle = (m) => m.title || m.sid.slice(0, 8);
