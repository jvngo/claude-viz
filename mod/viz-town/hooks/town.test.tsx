import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'viz-town',
  component: 'Pane',
  requestId: 'town',
  props: {
    title: 'Delivery town',
    isFocused: false,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

test('the pane draws the town on desktop and a list elsewhere', async ($, on) => {
  on('command.register', () => ({ value: { command: 'town' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))
  let clock = 1_000
  on('clock.now', () => ({ value: (clock += 400) }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'ls -la' })
  await $.tool.call({ tool: 'Read', file_path: '/a/b/notes.md' })

  const desk = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const svg = await desk.find({ type: 'Svg' })
  expect(JSON.stringify(svg)).toContain('2 deliveries')
  expect(JSON.stringify(svg)).toContain('notes.md')
  await desk.unmount()

  const term = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await term.find({ type: 'Text', text: /Bash/ }))?.text).toBe('✓ Bash ls -la')
  await term.unmount()
})
