import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { demoClock, Problem, type Clock } from '../src/policy'
import { processDueRejections } from '../src/service'
import { config } from './database'

const { connectionString, demoNow } = config()
// Use the Worker's clock, so a frozen DEMO_NOW never rejects an order before its deadline.
let clock: Clock
try {
  clock = demoClock(demoNow)
} catch (error) {
  if (!(error instanceof Problem)) throw error
  console.error(error.message)
  process.exit(1)
}
const client = new pg.Client({ connectionString })
await client.connect()
try {
  const db = drizzle(client)
  const cutoff = clock()
  const batchSize = 100
  let total = 0
  let processed: number
  do {
    processed = await processDueRejections(db, () => cutoff, batchSize)
    total += processed
  } while (processed === batchSize)
  console.log(
    `Rejected ${total} overdue ${total === 1 ? 'order' : 'orders'} as of ${cutoff.toISOString()}.`,
  )
} finally {
  await client.end()
}
