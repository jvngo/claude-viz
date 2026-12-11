// One tool call: a trip a courier makes to the building of its kind.
export type Trip = {
  id: string
  tool: string
  cat: string
  agent: string
  label: string
  error: boolean
  start: number
  end: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'viz-town': { trips: Shaped<Trip[]> }
  }
}
