import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { preview } from 'vite'
import { smoke } from './smoke.mjs'

const port = Number(process.env.REVIEW_PORT || 15173)
const apiPort = Number(process.env.REVIEW_API_PORT || 18787)
const api = 'http://127.0.0.1:' + apiPort
const worker = spawn(
  process.execPath,
  [
    'node_modules/wrangler/bin/wrangler.js',
    'dev',
    '--local',
    '--ip',
    '127.0.0.1',
    '--port',
    String(apiPort),
    '--inspector-port',
    '0',
  ],
  { stdio: ['ignore', 'inherit', 'inherit'] },
)
const stopped = once(worker, 'exit')
let panel
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => worker.kill('SIGTERM'))
}
try {
  for (let i = 0; ; i++) {
    if (i >= 120) throw Error('Worker did not become ready within one minute')
    if (worker.exitCode !== null || worker.signalCode) throw Error('Worker stopped before startup')
    if (
      await fetch(api + '/openapi.json', { signal: AbortSignal.timeout(1500) })
        .then((r) => r.ok)
        .catch(() => false)
    )
      break
    await sleep(500)
  }
  panel = await preview({
    root: 'web',
    preview: {
      host: process.env.REVIEW_BIND || '127.0.0.1',
      port,
      strictPort: true,
      proxy: { '/api': api, '/openapi.json': api },
    },
  })
  const url = 'http://127.0.0.1:' + port
  await smoke(url, process.argv[2] === 'smoke')
  if (process.argv[2] === 'serve') {
    console.log('Open ' + url)
    if (!process.env.REVIEW_BIND) {
      console.log(
        "Read the tokens privately with grep -E '^(LINDEN|CAIS)_TOKEN=' " + process.cwd() + '/.dev.vars',
      )
    }
    const [code] = await stopped
    if (code) process.exitCode = code
  }
} finally {
  worker.kill('SIGTERM')
  await panel?.close()
  await stopped
}
