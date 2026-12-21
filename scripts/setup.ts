import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { demoClock } from '../src/policy'
import { freshToken, initialize } from './database'

// Freeze the seed at a time when both restaurants are open. Remove DEMO_NOW for a live clock.
if (!existsSync('.dev.vars')) {
  const password = freshToken()
  writeFileSync(
    '.dev.vars',
    [
      'POSTGRES_PASSWORD=' + password,
      'DATABASE_URL=postgres://postgres:' + password + '@127.0.0.1:55432/restaurant',
      'LINDEN_TOKEN=' + freshToken(),
      'CAIS_TOKEN=' + freshToken(),
      'DEMO_NOW=2026-12-18T19:55:00Z',
      'MODEL_URL=http://127.0.0.1:18095/v1',
      'MODEL_NAME=qwen3-4b',
      '',
    ].join('\n'),
    { flag: 'wx', mode: 0o600 },
  )
}
const env = { ...parseEnv(readFileSync('.dev.vars', 'utf8')), ...process.env }
if (!env.DATABASE_URL || !env.LINDEN_TOKEN || !env.CAIS_TOKEN || env.LINDEN_TOKEN === env.CAIS_TOKEN)
  throw Error('Check .dev.vars database and distinct tokens')
if (!process.argv.includes('--external'))
  execFileSync('docker', ['compose', 'up', '-d', '--wait'], {
    stdio: 'inherit',
    env: { ...process.env, POSTGRES_PASSWORD: env.POSTGRES_PASSWORD },
  })
const client = new pg.Client({ connectionString: env.DATABASE_URL })
await client.connect().catch((e) => {
  // A Compose volume keeps the password of the .dev.vars it was created with.
  if (e.code !== '28P01') throw e
  console.error('This database was created with another .dev.vars. Restore that file, or remove the')
  console.error('database with "docker compose --env-file .dev.vars down --volumes" and repeat.')
  process.exit(1)
})
try {
  // The seed is a function of this instant alone.
  await initialize(drizzle(client), [env.LINDEN_TOKEN, env.CAIS_TOKEN], demoClock(env.DEMO_NOW)())
  console.log('Database ready. Copy a demo token from .dev.vars into the panel.')
} finally {
  await client.end()
}
