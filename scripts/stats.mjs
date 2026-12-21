// How many people use Loom: the numbers the Worker keeps at remote.loom.baby/v1/stats.
// The key is in remote/.stats-key (not in git). Usage: npm run stats [-- days]
import { readFileSync } from 'node:fs'

const address = (process.env.LOOM_REMOTE_URL || 'https://remote.loom.baby').replace(/\/+$/, '')
let key
try {
  key = readFileSync(new URL('../remote/.stats-key', import.meta.url), 'utf8').trim()
} catch {
  console.error('No key: put the stats key in remote/.stats-key.')
  process.exit(1)
}
const days = Number(process.argv[2]) || 30
const r = await fetch(`${address}/v1/stats?days=${days}`, { headers: { Authorization: `Bearer ${key}` } })
if (!r.ok) {
  console.error(r.status === 404 ? 'The Worker refused the key, or has no stats yet (deploy it first).' : `The Worker answered ${r.status}.`)
  process.exit(1)
}
const s = await r.json()
console.log(`Today (${s.today}, UTC): ${s.activeToday} using Loom`)
console.log(`Last 7 days: ${s.active7Days}    Last 30 days: ${s.active30Days}    Installs ever counted: ${s.installsEver}`)
if (s.versions7Days.length) {
  console.log('\nVersions in the last 7 days:')
  for (const v of s.versions7Days) console.log(`  ${String(v.version).padEnd(10)} ${v.users}`)
}
if (s.daily.length) {
  console.log('\nDay         Users  New')
  for (const d of s.daily) console.log(`${d.day}  ${String(d.users).padStart(5)}  ${String(d.new).padStart(3)}`)
}
