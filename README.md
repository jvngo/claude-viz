# claude-viz

A live, read-only view of what Claude Code is doing. It follows the session
transcripts Claude Code writes to `~/.claude/projects` and shows them in two
pages: a timeline of every tool call, and an animated delivery town where
couriers carry each call to its building.

It only reads. You can't send prompts from these pages; you keep typing in
Claude Code.

## Run it

Needs Node 18 or newer. There is nothing to install.

```bash
node server.js
```

Then open http://localhost:4777. To use another port, pass it as the first
argument: `node server.js 5000`.

The server listens on 127.0.0.1 only, and answers only requests addressed to
localhost.

### Open it in every session

`hooks/session-start.sh` is a Claude Code SessionStart hook. At the start of
each new session it starts the server if it isn't running, and asks Claude to
open `/play` in the desktop app's browser pane. Add it to your own
`~/.claude/settings.json`, with the path to your clone:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup",
        "hooks": [
          { "type": "command", "command": "~/Development/claude-viz/hooks/session-start.sh", "timeout": 10 }
        ]
      }
    ]
  }
}
```

The server it starts keeps running after the session ends and logs to
`~/.claude/claude-viz.log`. Sessions without the browser pane, such as the
terminal, only get the server.

## The pages

Both pages open on **All active sessions**: every session with activity in
the last 30 minutes, across all projects. Sessions that start while you watch
join in. The dropdown lists your 40 most recent sessions, so you can pick a
single one instead, live or finished.

### Timeline (`/`)

- One row per session, then a lane for the main conversation and one for each
  subagent and workflow agent.
- Each tool call is a bar, coloured by kind (read, edit, bash, agent, web,
  MCP, other). Calls that overlap stack into extra rows.
- Long idle stretches are squeezed into short gaps so the busy parts stay
  readable.
- Hover a bar, prompt or reply for a summary, or a lane label for the lane's
  state, counts and last call. Click a bar for its full input and result.
- Totals at the top: tool calls, running calls, errors, subagents, output
  tokens, active time, plus the context-window size for a single session.

### Delivery town (`/play`)

- Every session is a courier at **Claude HQ**, with its own number and
  colour. Subagents and workflow agents walk out of the **Agent garage** and
  back.
- Each tool call is a package carried down the street to its building:
  Library (read), Workshop (edit), Terminal (bash), Portal (web),
  Switchboard (MCP), Agent garage, Toolshed (other). The courier waits there
  for the result and carries it home as an envelope, white if the call worked
  and red if it failed.
- Vans bring your prompts from the **You** mailbox and take replies back.
- The legend names each session and what its courier is doing. Hover a
  courier for who it works for and what it carries.
- **Live** follows what happens now. **Replay** plays the history back at
  1× to 200× and skips idle stretches; the slider scrubs through time.
- It picks a wide or tall town to fit the window.
- When a session waits for you, its courier sits at a table on the **Cafe**
  terrace, a sign counts the waiting sessions, and the tab title shows the
  count.
- Failed calls trip the courier over with a red puff; a denied call bounces it
  off a barrier at the door.
- Buildings grow taller with use. A moving truck calls at HQ when a session
  compacts its context, a mail plane brings each prompt, and a bus drops off
  a workflow's agents.
- Agents resting between tool calls sit on a tree under the Agent garage: a
  branch per workflow phase or parent agent, with a line saying whether each
  is thinking, writing or waiting.
- Day and night follow the real sunrise and sunset, computed for Oslo; change
  `LAT` and `LON` in `play.html` for another place.
- Hover a building for what it is for and what happened there. **🎥 Follow**
  lets a click on a courier zoom in and follow it (Esc to stop), the bell
  turns on a delivery chime, and **⏩ Today** replays the whole day as a
  90-second timelapse.

## How it works

- `server.js` tails the transcripts: `<session>.jsonl`, plus
  `<session>/subagents/agent-*.jsonl` and
  `<session>/subagents/workflows/<run>/agent-*.jsonl`. It streams new lines to
  the page over Server-Sent Events. Large files are read in slices, so a big
  backlog doesn't block the server.
  The multi-session streams (All active sessions, Today) are slimmed: images
  dropped and long results and inputs clipped at 4000 characters. Pick a
  single session to get every line in full.
- `model.js` turns those lines into sessions, lanes, tool calls, prompts,
  replies and token usage. The timeline and the tests share it.
- `client.js` holds the helpers both pages use; `index.html` and `play.html`
  are the pages.

A call with no result stops counting as running once its session has written
nothing for 15 minutes.

## Tests

```bash
node test.js
```

Give it a transcript to also replay real data through the model:

```bash
node test.js ~/.claude/projects/<project>/<session>.jsonl
```

## License

MIT, see [LICENSE](LICENSE).
