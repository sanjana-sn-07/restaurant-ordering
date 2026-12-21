import { defineConfig } from 'orval'
export default defineConfig({
  restaurant: {
    input: './openapi.json',
    output: {
      target: './web/src/api.ts',
      client: 'fetch',
      headers: true,
      override: {
        fetch: { includeHttpResponseReturnType: false },
        mutator: { path: './web/src/request.ts', name: 'request' },
      },
    },
  },
})
