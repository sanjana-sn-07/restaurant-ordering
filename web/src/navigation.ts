export const views = ['Orders', 'Settings', 'Assistant'] as const
export type View = (typeof views)[number]
export type Filter = 'all' | 'active' | 'history'
export type QueueLocation = {
  orderId?: string
  filter: Filter
  cursors: string[]
}

function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(value)
  )
}

export function currentView(): View {
  if (location.hash === '#/settings') return 'Settings'
  if (location.hash === '#/assistant') return 'Assistant'
  return 'Orders'
}

export function currentQueue(): QueueLocation {
  const [path, query] = location.hash.split('?')
  const params = new URLSearchParams(query)
  const filter = params.get('filter')
  const cursor = params.get('cursor')
  const orderId = path.split('/')[2]
  // Keep earlier page boundaries in this history entry. Copied links need only the current cursor.
  const saved = history.state?.cursors
  const cursors = !identifier(cursor)
    ? []
    : Array.isArray(saved) && saved.every(identifier) && saved.at(-1) === cursor
      ? saved
      : [cursor]
  return {
    orderId: path.startsWith('#/orders/') && identifier(orderId) ? orderId.toLowerCase() : undefined,
    filter: filter === 'active' || filter === 'history' ? filter : 'all',
    cursors,
  }
}

export function recordQueue({ orderId, filter, cursors }: QueueLocation, replace: boolean) {
  const params = new URLSearchParams()
  if (filter !== 'all') params.set('filter', filter)
  const cursor = cursors.at(-1)
  if (cursor) params.set('cursor', cursor)
  const hash = '#/orders' + (orderId ? '/' + orderId : '') + (params.size ? '?' + params : '')
  if (replace || location.hash === hash) history.replaceState({ cursors }, '', hash)
  else history.pushState({ cursors }, '', hash)
}

export function recordView(view: View) {
  const queue = currentView() === 'Orders' ? currentQueue() : history.state?.queue
  if (view === 'Orders' && queue) {
    recordQueue(queue, false)
    return
  }
  history.pushState({ queue }, '', '#/' + view.toLowerCase())
}

export function clearLocation() {
  history.replaceState(null, '', location.pathname + location.search)
}
