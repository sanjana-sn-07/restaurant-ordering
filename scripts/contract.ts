import { writeFileSync } from 'node:fs'
import app, { doc } from '../src/index'
writeFileSync('openapi.json', JSON.stringify(app.getOpenAPIDocument(doc), null, 2) + '\n')
