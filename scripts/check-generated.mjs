import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Regenerate away from the working tree so a failed check leaves local edits intact.
const scratch = mkdtempSync(join(tmpdir(), 'restaurant-contract-'))
try {
  for (const path of [
    'package.json',
    'orval.config.ts',
    'scripts/contract.ts',
    'src',
    'web/src/request.ts',
  ]) {
    cpSync(path, join(scratch, path), { recursive: true })
  }
  symlinkSync(resolve('node_modules'), join(scratch, 'node_modules'), 'junction')
  execFileSync('pnpm', ['generate'], { cwd: scratch, stdio: 'inherit' })
  for (const path of ['openapi.json', 'web/src/api.ts']) {
    if (!readFileSync(path).equals(readFileSync(join(scratch, path))))
      throw new Error('Generated file differs: ' + path + '. Run pnpm generate and review the diff.')
  }
  console.log('OpenAPI and Orval client match the application.')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
