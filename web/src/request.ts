import type { ProblemCode } from './api'

export class ApiError extends Error {
  constructor(
    public code: ProblemCode,
    message: string,
  ) {
    super(message)
  }
}

const tokenKey = 'restaurant.token'
let bearer = ''
export function hasSession() {
  try {
    bearer = sessionStorage.getItem(tokenKey) ?? ''
  } catch {
    // A browser that blocks storage can still use the in-memory connection.
  }
  return Boolean(bearer)
}

export function token(value: string) {
  bearer = value
  try {
    if (value) sessionStorage.setItem(tokenKey, value)
    else sessionStorage.removeItem(tokenKey)
  } catch {
    // Keep sign-in usable when storage is disabled.
  }
}
export async function request<T>(url: string, options: RequestInit): Promise<T> {
  const headers = new Headers(options.headers)
  if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + bearer)
  const response = await fetch(url, { ...options, headers })
  const data = await response.json()
  if (!response.ok) {
    if (data.code === 'INVALID_HOURS' && Number.isInteger(data.details?.day)) {
      const day = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][
        data.details.day
      ]
      throw new Error('Check ' + day + '. ' + data.message)
    }
    if (data.code === 'VERSION_CONFLICT' && url === '/api/settings')
      throw new Error('Settings changed elsewhere. Reload and review before saving again.')
    throw new ApiError(data.code, data.message)
  }
  return data
}
