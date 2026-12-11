import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Trip } from '../types'
import { draw } from './town'

const PANE = 'town'
const TITLE = 'Delivery town'
const KEEP = 80
// Same buckets as claude-viz's model.js.
const CATEGORIES: [RegExp, string][] = [
  [/^(Read|Grep|Glob|LS)$/, 'read'],
  [/^(Edit|Write|MultiEdit|NotebookEdit)$/, 'edit'],
  [/^Bash$/, 'bash'],
  [/^(Agent|Task|Workflow)$/, 'agent'],
  [/^(WebFetch|WebSearch)$|Browser|chrome/, 'web'],
  [/^mcp__/, 'mcp'],
]
const category = (tool: string) => CATEGORIES.find(([re]) => re.test(tool))?.[1] ?? 'other'

const trips = atom({ plugin: 'viz-town', key: 'trips' } as const, [], { shape: 'trips-1' })

function summary(e: Record<string, unknown>): string {
  for (const k of ['description', 'file_path', 'command', 'pattern', 'url', 'query', 'prompt']) {
    const v = e[k]
    if (typeof v === 'string' && v) return (k === 'file_path' ? v.split('/').pop() ?? v : v).slice(0, 60)
  }
  return ''
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'town', description: 'Show this session as a delivery town in a pane' })
    void $.ui.open({ id: PANE, title: TITLE })
    return next(e)
  })

  on('command.run', { command: 'town' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: 'Delivery town opened.' }
  })

  on('tool.call', async ($, e, next) => {
    const trip: Trip = {
      id: e.tool_use_id,
      tool: e.tool,
      cat: category(e.tool),
      agent: e.agentId ?? 'main',
      label: summary(e as unknown as Record<string, unknown>),
      error: false,
      start: await $.clock.now(),
      end: null,
    }
    await update($, trips, list => [...list, trip].slice(-KEEP))
    const ran = await next(e)
    const error = ran.deny !== undefined || ran.isError === true
    const end = await $.clock.now()
    await update($, trips, list => list.map(t => (t.id === trip.id ? { ...t, end, error } : t)))
    return ran
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const list = await read($, trips)
    if (e.surface === 'desktop' || e.surface === 'mobile') {
      const { Svg } = $.ui.resolve(e)
      return <Svg source={draw(list, await $.clock.now())} alt="This session's tool calls as couriers delivering packages" isInteractive />
    }
    // Surfaces without Svg get the plain list.
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {list.length === 0 && <Text dimColor>No deliveries yet.</Text>}
        {list.slice(-20).map(t => (
          <Text dimColor={t.end !== null}>
            {t.end === null ? '…' : t.error ? '✗' : '✓'} {t.tool} {t.label}
          </Text>
        ))}
      </Box>
    )
  })
}
