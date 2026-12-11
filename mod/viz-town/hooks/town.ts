// Plans each courier's walk from the trips' times and draws the town as one SVG
// whose SMIL animation walks the couriers on between redraws.
import type { Trip } from '../types'

type Pt = [number, number]
type Carry = 'none' | 'pkg' | 'env' | 'err'
// From this key's time to the next, the courier moves from p to the next p, holding `carry`.
export type Key = { t: number; p: Pt; carry: Carry; color: string }
export type Plan = { agent: string; color: string; keys: Key[]; goneAt: number }

// Drawn narrow on purpose: the pane is narrow, and a wider drawing is scaled down to fit it.
const W = 400
const H = 900
const STREET_X = 200
const BW = 62 // half a building's width
const SPEED = 0.3 // town units per millisecond
const GONE_MS = 5000 // a subagent's courier stays home this long after its last trip

export const STATIONS: Record<string, { name: string; icon: string; color: string; x: number; y: number }> = {
  read: { name: 'Library', icon: '📚', color: '#5b9cff', x: 85, y: 190 },
  mcp: { name: 'Switchboard', icon: '📡', color: '#2fd3d3', x: 85, y: 390 },
  edit: { name: 'Workshop', icon: '🔨', color: '#f5b83d', x: 85, y: 590 },
  other: { name: 'Toolshed', icon: '🧰', color: '#8a93a6', x: 85, y: 790 },
  bash: { name: 'Terminal', icon: '💻', color: '#3fd68f', x: 315, y: 210 },
  desk: { name: 'Claude HQ', icon: '🏢', color: '#e6e9ef', x: 315, y: 410 },
  web: { name: 'Portal', icon: '🌐', color: '#ff6fa8', x: 315, y: 610 },
  agent: { name: 'Agent garage', icon: '🛖', color: '#b77cff', x: 315, y: 810 },
}
const COURIERS = ['#ff8c5a', '#b77cff', '#5b9cff', '#3fd68f', '#ffd84d', '#ff6fa8', '#2fd3d3']

// Where a courier stands at a building: in front of its door, a few abreast.
export function spot(cat: string, slot: number): Pt {
  const st = STATIONS[cat]
  const toward = st.x < STREET_X ? 1 : -1
  const n = slot % 6
  return [st.x + toward * (BW + 14 + Math.floor(n / 3) * 20), st.y + 40 + ((n % 3) - 1) * 30]
}

// Walks along the side road to the street, down the street, and up the next side road.
function walk(keys: Key[], to: Pt, depart: number, carry: Carry, color: string, speed: number): number {
  let { p } = keys[keys.length - 1]
  let t = depart
  keys.push({ t, p, carry, color })
  for (const q of [[STREET_X, p[1]], [STREET_X, to[1]], to] as Pt[]) {
    t += Math.hypot(q[0] - p[0], q[1] - p[1]) / speed
    p = q
    keys.push({ t, p, carry, color })
  }
  keys[keys.length - 1].carry = 'none'
  return t
}

export function plan(trips: Trip[]): Plan[] {
  const byAgent = new Map<string, Trip[]>()
  for (const t of trips) byAgent.set(t.agent, [...(byAgent.get(t.agent) ?? []), t])
  return [...byAgent].map(([agent, list], slot) => {
    const home = spot(agent === 'main' ? 'desk' : 'agent', slot)
    const keys: Key[] = [{ t: list[0].start, p: home, carry: 'none', color: '' }]
    let free = list[0].start
    for (let i = 0; i < list.length; i++) {
      const trip = list[i]
      // A courier that fell behind runs to catch up.
      const speed = free > trip.start + 1500 ? SPEED * 2.5 : SPEED
      const arrive = walk(keys, spot(trip.cat, slot), Math.max(free, trip.start), 'pkg', STATIONS[trip.cat].color, speed)
      if (trip.end === null) return { agent, color: COURIERS[slot % COURIERS.length], keys, goneAt: Infinity }
      const leave = Math.max(arrive, trip.end)
      const next = list[i + 1]
      free = next && next.start <= leave ? leave : walk(keys, home, leave, trip.error ? 'err' : 'env', '', speed)
    }
    return { agent, color: COURIERS[slot % COURIERS.length], keys, goneAt: agent === 'main' ? Infinity : free + GONE_MS }
  })
}

// The keys from `now` on: the first is where the courier is now.
export function ahead(keys: Key[], now: number): Key[] {
  const i = keys.findIndex(k => k.t > now)
  if (i === -1) return [{ ...keys[keys.length - 1], t: now }]
  if (i === 0) return [{ ...keys[0], t: now }, ...keys]
  const a = keys[i - 1]
  const b = keys[i]
  const f = (now - a.t) / (b.t - a.t)
  const p: Pt = [a.p[0] + (b.p[0] - a.p[0]) * f, a.p[1] + (b.p[1] - a.p[1]) * f]
  return [{ ...a, t: now, p }, ...keys.slice(i)]
}

const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)
const fmt = (n: number) => +n.toFixed(4)

function courier(pl: Plan, now: number): string {
  const ks = ahead(pl.keys, now)
  const dur = (ks[ks.length - 1].t - now) / 1000
  const name = pl.agent === 'main' ? 'Claude' : `agent ${pl.agent.slice(0, 6)}`
  const body = `<circle r="17" fill="${pl.color}"/><circle cx="-6" cy="-3" r="3" fill="#14161c"/><circle cx="6" cy="-3" r="3" fill="#14161c"/>` +
    `<text y="34" font-size="13" text-anchor="middle" fill="${pl.color}">${esc(name)}</text>`
  const [x, y] = ks[0].p
  if (dur <= 0 || ks.length < 2) {
    return `<g transform="translate(${fmt(x)},${fmt(y)})">${body}</g>`
  }
  const times = ks.map(k => fmt((k.t - now) / 1000 / dur)).join(';')
  const motion = `<animateMotion dur="${fmt(dur)}s" fill="freeze" calcMode="linear" keyTimes="${times}" values="${ks.map(k => `${fmt(k.p[0] - x)},${fmt(k.p[1] - y)}`).join(';')}"/>`
  const show = (on: (k: Key) => boolean) =>
    `<animate attributeName="opacity" dur="${fmt(dur)}s" fill="freeze" calcMode="discrete" keyTimes="${times}" values="${ks.map(k => (on(k) ? 1 : 0)).join(';')}"/>`
  const pkgColors = ks.map(k => k.color || '#000').join(';')
  const pkg = `<rect x="-9" y="-40" width="18" height="16" rx="3" opacity="${ks[0].carry === 'pkg' ? 1 : 0}" fill="${ks[0].color || '#000'}">` +
    show(k => k.carry === 'pkg') +
    `<animate attributeName="fill" dur="${fmt(dur)}s" fill="freeze" calcMode="discrete" keyTimes="${times}" values="${pkgColors}"/></rect>`
  const env = (kind: Carry, fill: string) =>
    `<rect x="-10" y="-38" width="20" height="13" rx="2" fill="${fill}" opacity="${ks[0].carry === kind ? 1 : 0}">${show(k => k.carry === kind)}</rect>`
  return `<g transform="translate(${fmt(x)},${fmt(y)})"><g>${motion}${body}${pkg}${env('env', '#f4f4f4')}${env('err', '#ff5a5a')}</g></g>`
}

export function draw(trips: Trip[], now: number): string {
  const open = trips.filter(t => t.end === null)
  const errors = trips.filter(t => t.error).length
  const last = trips[trips.length - 1]
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system, system-ui, sans-serif">`,
    `<rect width="${W}" height="${H}" rx="16" fill="#14161c"/>`,
    `<text x="24" y="44" font-size="22" fill="#e6e9ef">${trips.length} deliveries · ${open.length} out · ${errors} ✗</text>`,
    `<text x="24" y="76" font-size="17" fill="#8a93a6">${last ? esc(`${last.tool} ${last.label}`.slice(0, 34)) : 'Waiting for the first delivery…'}</text>`,
    `<rect x="${STREET_X - 20}" y="100" width="40" height="${H - 125}" rx="20" fill="#262a33"/>`,
    `<line x1="${STREET_X}" y1="120" x2="${STREET_X}" y2="${H - 45}" stroke="#4a505c" stroke-width="3" stroke-dasharray="16 14"/>`,
  ]
  for (const [cat, st] of Object.entries(STATIONS)) {
    const busy = open.filter(t => t.cat === cat).length
    const left = st.x < STREET_X
    out.push(
      `<rect x="${left ? st.x + BW : STREET_X}" y="${st.y + 22}" width="${left ? STREET_X - st.x - BW : st.x - BW - STREET_X}" height="36" fill="#262a33"/>`,
      `<polygon points="${st.x - BW - 8},${st.y - 50} ${st.x},${st.y - 88} ${st.x + BW + 8},${st.y - 50}" fill="${st.color}" opacity="0.85"/>`,
      `<rect x="${st.x - BW}" y="${st.y - 50}" width="${BW * 2}" height="110" rx="8" fill="#1d2027" stroke="${st.color}" stroke-width="${busy ? 5 : 1.5}" stroke-opacity="${busy ? 1 : 0.5}"/>`,
      `<text x="${st.x}" y="${st.y + 8}" font-size="40" text-anchor="middle">${st.icon}</text>`,
      `<text x="${st.x}" y="${st.y + 44}" font-size="15" font-weight="600" text-anchor="middle" fill="${st.color}">${esc(st.name)}</text>`,
    )
    if (busy) out.push(`<text x="${st.x + BW - 6}" y="${st.y - 30}" font-size="16" text-anchor="end" fill="${st.color}">×${busy}</text>`)
  }
  for (const pl of plan(trips)) if (now < pl.goneAt) out.push(courier(pl, now))
  out.push('</svg>')
  return out.join('')
}
