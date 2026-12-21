import { useState, useEffect, useRef, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import * as Collapsible from '@radix-ui/react-collapsible'
import * as api from './api'
import {
  currentView,
  currentQueue,
  recordView,
  recordQueue,
  clearLocation,
  views,
  type Filter,
  type View,
} from './navigation'
import { token, hasSession, ApiError } from './request'
import { Icon } from './icons'
import restaurantArt from './restaurant.svg'
import './style.css'

const money = (amount: number) => '€' + (amount / 100).toFixed(2)
const labels: Record<string, string> = {
  acceptingOrders: 'Accepting orders',
  deliveryEnabled: 'Delivery',
  pickupEnabled: 'Pickup',
  autoAccept: 'Auto-accept',
  prepMinutes: 'Preparation time (min)',
  autoRejectAfterMinutes: 'Automatic rejection (minutes, 0 disables)',
  deliveryMinimumCents: 'Delivery minimum',
  pickupMinimumCents: 'Pickup minimum',
  deliveryFeeCents: 'Delivery fee',
  hours: 'Opening hours',
  timezone: 'Time zone',
}
const title = (key: string) => labels[key] ?? key.charAt(0).toUpperCase() + key.slice(1)
const print = (key: string, v: unknown) =>
  key.endsWith('Cents')
    ? money(Number(v))
    : typeof v === 'boolean'
      ? v
        ? 'On'
        : 'Off'
      : typeof v === 'object'
        ? JSON.stringify(v)
        : String(v)
const formatters = new Map<string, Intl.DateTimeFormat>()
function date(time: string, zone: string) {
  let formatter = formatters.get(zone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: zone,
    })
    formatters.set(zone, formatter)
  }
  return formatter.format(new Date(time))
}

function eventLabel(event: api.OrderEvent) {
  if (event.action === 'create')
    return event.status === 'accepted'
      ? 'Order placed and automatically accepted'
      : 'Order placed, awaiting acceptance'
  const labels: Record<string, string> = {
    accept: 'Order accepted',
    start: 'Preparation started',
    ready: 'Order marked ready',
    dispatch: 'Out for delivery',
    complete: 'Order completed',
    reject: 'Order rejected',
    cancel: 'Order cancelled',
    fail: 'Delivery failed',
  }
  return labels[event.action] ?? title(event.status)
}

function eventSource(event: api.OrderEvent) {
  if (event.actor === 'seed') return 'Sample history'
  if (event.actor === 'demo:checkout') return 'Sample checkout'
  if (event.actor === 'demo:operator') return 'Sample staff action'
  if (event.actor === 'operator') return 'Restaurant staff'
  if (event.actor === 'auto-reject') return 'Automatic rejection deadline'
  if (event.actor.startsWith('assistant:')) return 'Staff approval via assistant'
  return event.actor === 'checkout' ? 'Customer checkout' : 'System'
}

const short = (id: string) => '#' + id.slice(-6).toUpperCase()
function useTask() {
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  async function run(task: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await task()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Connection failed')
    } finally {
      setBusy(false)
    }
  }
  return { run, busy, clearError: () => setError(''), error: error && <p role="alert">{error}</p> }
}
function App() {
  const [venue, setVenue] = useState<api.Restaurant>()
  const [view, selectView] = useState(currentView)
  const [restoring, setRestoring] = useState(hasSession)
  const [retrySession, setRetrySession] = useState(false)
  const [navigation, setNavigation] = useState(0)
  const switcher = useRef<HTMLDialogElement>(null)
  const { error, busy, run, clearError } = useTask()
  function restoreSession() {
    setRestoring(true)
    setRetrySession(false)
    run(async () => {
      try {
        setVenue(await api.getRestaurant())
      } catch (error) {
        if (error instanceof ApiError && error.code === 'UNAUTHORIZED') {
          token('')
        } else {
          setRetrySession(true)
        }
        throw error
      } finally {
        setRestoring(false)
      }
    })
  }
  useEffect(() => {
    function followLocation() {
      selectView(currentView())
      setNavigation((n) => n + 1)
    }
    window.addEventListener('hashchange', followLocation)
    if (restoring) restoreSession()
    return () => window.removeEventListener('hashchange', followLocation)
  }, [])
  function setView(next: View) {
    if (next === view) return
    recordView(next)
    selectView(next)
  }
  function connect(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const candidate = String(new FormData(e.currentTarget).get('token')).trim()
    run(async () => {
      // A rejected token must not disconnect the current restaurant.
      const next = await api.getRestaurant({ headers: { Authorization: 'Bearer ' + candidate } })
      token(candidate)
      switcher.current?.close()
      if (venue && next.id !== venue.id) {
        clearLocation()
        selectView('Orders')
      }
      setVenue(next)
    })
  }
  function exit() {
    token('')
    setRetrySession(false)
    clearError()
    setVenue(undefined)
    clearLocation()
    selectView('Orders')
  }
  const connectionForm = (
    <form onSubmit={connect}>
      <label>
        Restaurant token
        <span className="token-field">
          <Icon name="key" />
          <input
            name="token"
            type="password"
            autoComplete="off"
            required
            placeholder="Paste your token"
            onInput={clearError}
            disabled={busy}
          />
        </span>
      </label>
      <div className="login-message">{error}</div>
      <div className="connect-actions">
        {venue && (
          <button
            type="button"
            className="light"
            disabled={busy}
            onClick={() => switcher.current?.close()}
          >
            Cancel
          </button>
        )}
        <button disabled={busy}>
          {busy ? 'Connecting…' : 'Connect'}
          <Icon name="arrow" />
        </button>
      </div>
    </form>
  )
  return (
    <>
      <header>
        <div className="bar">
          <strong className="brand">
            <span>
              <Icon name="cloche" />
            </span>
            Restaurant Operations
          </strong>
          {venue && (
            <nav aria-label="Workspace">
              {views.map((v) => (
                <button
                  key={v}
                  aria-current={view === v ? 'page' : undefined}
                  onClick={() => setView(v)}
                >
                  <Icon name={v} />
                  {v}
                </button>
              ))}
            </nav>
          )}
          {venue && (
            <div className="utilities">
              <strong className="venue">{venue.name}</strong>
              <button className="light" onClick={() => switcher.current?.showModal()}>
                Switch restaurant
              </button>
              <dialog
                ref={switcher}
                aria-labelledby="switch-title"
                onCancel={(event) => {
                  if (busy) event.preventDefault()
                }}
                onClose={(event) => {
                  event.currentTarget.querySelector('form')?.reset()
                  clearError()
                }}
              >
                <h2 id="switch-title">Switch restaurant</h2>
                <p>You’re connected to {venue.name}. Enter another restaurant’s token to switch.</p>
                {connectionForm}
                <button className="plain" disabled={busy} onClick={exit}>
                  Sign out
                </button>
              </dialog>
            </div>
          )}
        </div>
      </header>
      {restoring ? (
        <main aria-busy="true">Connecting…</main>
      ) : retrySession ? (
        <main className="entry">
          <article>
            <img src={restaurantArt} alt="" />
            <div className="connect">
              <h1>Connection interrupted</h1>
              {error}
              <div className="actions">
                <button onClick={restoreSession}>Retry connection</button>
                <button className="light" onClick={exit}>
                  Sign out
                </button>
              </div>
            </div>
          </article>
        </main>
      ) : venue ? (
        <Panel key={venue.id} venue={venue} view={view} setView={setView} navigation={navigation} />
      ) : (
        <main className="entry">
          <article>
            <img src={restaurantArt} alt="" />
            <div className="connect">
              <h1>Connect to your restaurant</h1>
              <p>Enter your restaurant token to manage orders, update settings and use the assistant.</p>
              {connectionForm}
            </div>
          </article>
        </main>
      )}
    </>
  )
}

function Panel({
  navigation,
  venue,
  view,
  setView,
}: {
  venue: api.Restaurant
  navigation: number
  view: View
  setView: (view: View) => void
}) {
  const [revision, refresh] = useState(0),
    [prompt, setPrompt] = useState('')
  return (
    <main>
      {venue.demoNow && (
        <div className="demo-clock">
          <Icon name="clock" /> Demo time fixed at {date(venue.demoNow, 'UTC')} UTC
        </div>
      )}
      {view === 'Orders' && (
        <Orders
          key={navigation + ':' + revision}
          ask={(s) => {
            setView('Assistant')
            setPrompt(s)
          }}
        />
      )}
      {view === 'Settings' && <Settings key={revision} />}
      <div hidden={view !== 'Assistant'}>
        <Assistant
          name={venue.name}
          active={view === 'Assistant'}
          prompt={prompt}
          clear={() => setPrompt('')}
          changed={() => refresh((n) => n + 1)}
        />
      </div>
    </main>
  )
}

function Orders({ ask }: { ask: (message: string) => void }) {
  const [page, setPage] = useState<api.OrderPage>()
  const [missingLink, setMissingLink] = useState(false)
  const [order, setOrder] = useState<api.OrderDetail>()
  const [filter, setFilter] = useState<Filter>('all')
  const [cursors, setCursors] = useState<string[]>([])
  const queue = useRef<HTMLDivElement>(null)
  const detailPanel = useRef<HTMLElement>(null)
  const { run, error, busy } = useTask()

  const mounted = useRef(false)
  async function load(
    id?: string,
    nextFilter = filter,
    history = cursors,
    restore = false,
  ): Promise<void> {
    let result: api.OrderPage
    try {
      result = await api.listOrders({
        status: nextFilter === 'all' ? undefined : nextFilter,
        cursor: history.at(-1),
      })
    } catch (error) {
      if (
        history.length &&
        error instanceof ApiError &&
        (error.code === 'NOT_FOUND' || error.code === 'INVALID_INPUT')
      )
        return load(id, nextFilter, [], true)
      throw error
    }
    // The last active ticket on a page can leave the queue as the user completes it.
    if (!result.orders.length && history.length) return load(undefined, nextFilter, [], true)
    const selected = result.orders.find((row) => row.id === id)
    let detail: api.OrderDetail | undefined
    // A bookmarked ticket may have moved off its page as new orders arrived.
    if (id && (selected || restore)) {
      try {
        const found = await api.getOrder(id)
        const active = found.allowedActions.length > 0
        if (nextFilter === 'all' || active === (nextFilter === 'active')) detail = found
      } catch (error) {
        if (!(
          error instanceof ApiError &&
          (error.code === 'NOT_FOUND' || error.code === 'INVALID_INPUT')
        ))
          throw error
      }
    }
    const unavailable = restore && !!id && !detail
    if (!detail && result.orders[0]) detail = await api.getOrder(result.orders[0].id)
    if (!mounted.current) return
    const moved = history !== cursors || nextFilter !== filter
    if (moved) queue.current?.scrollTo(0, 0)
    recordQueue({ orderId: detail?.id, filter: nextFilter, cursors: history }, restore || !moved)
    setMissingLink(unavailable)
    setFilter(nextFilter)
    setCursors(history)
    setPage(result)
    setOrder(detail)
  }
  useEffect(() => {
    mounted.current = true
    const initial = currentQueue()
    run(() => load(initial.orderId, initial.filter, initial.cursors, true))
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    // Restore a scrolled queue without moving the whole page on a phone.
    const list = queue.current
    const ticket = list?.querySelector('[aria-pressed="true"]')
    if (!list || !ticket) return
    const bounds = list.getBoundingClientRect()
    const selected = ticket.getBoundingClientRect()
    if (selected.top < bounds.top || selected.bottom > bounds.bottom)
      list.scrollTop += selected.top - bounds.top
  }, [order?.id, page])
  const loading = !page && !error
  const visible = page?.orders ?? []
  const next = page?.nextCursor
  return (
    <>
      <div className="row">
        <h1>Orders</h1>
        <button disabled={busy} className="light" onClick={() => run(() => load(order?.id))}>
          <Icon name="refresh" />
          Refresh
        </button>
      </div>
      {error}
      {missingLink && (
        <p role="alert">
          The linked order is unavailable in this queue. Check the selected ticket before taking an
          action.
        </p>
      )}
      <div className="columns">
        <article className="queue">
          <div className="row">
            <strong>
              Order queue{' '}
              {page && (
                <span className="count">
                  {visible.length}
                  {next ? '+' : ''}
                </span>
              )}
            </strong>
            <select
              aria-label="Filter orders"
              value={filter}
              disabled={busy || !page}
              onChange={(event) => {
                const value = event.target.value
                if (value === 'all' || value === 'active' || value === 'history')
                  run(() => load(order?.id, value, []))
              }}
            >
              <option value="all">All</option>
              <option value="active">Active</option>
              <option value="history">History</option>
            </select>
          </div>
          <div className="tickets" ref={queue}>
            {visible.map((row) => (
              <button
                key={row.id}
                disabled={busy}
                className="ticket"
                aria-pressed={order?.id === row.id}
                onClick={() =>
                  run(async () => {
                    const selected = await api.getOrder(row.id)
                    if (!mounted.current) return
                    setOrder(selected)
                    setMissingLink(false)
                    recordQueue({ orderId: row.id, filter, cursors }, false)
                    if (window.matchMedia('(max-width: 790px)').matches) {
                      requestAnimationFrame(() =>
                        detailPanel.current?.scrollIntoView({ block: 'start' }),
                      )
                    }
                  })
                }
              >
                <span>
                  <b>
                    {short(row.id)} · {title(row.mode)}
                  </b>
                  <small>
                    {date(row.createdAt, row.timezone)} · {money(row.totalCents)}
                  </small>
                </span>
                <em className={row.status}>{title(row.status)}</em>
              </button>
            ))}
            {!visible.length && (
              <p className="empty">
                {loading ? 'Loading orders…' : page ? 'No matching orders.' : 'Refresh to retry.'}
              </p>
            )}
          </div>
          {(next || cursors.length > 0) && (
            <div className="pager">
              <button
                className="light"
                disabled={busy || !cursors.length}
                onClick={() => run(() => load(undefined, filter, cursors.slice(0, -1)))}
              >
                Newer
              </button>
              <small>Page {cursors.length + 1}</small>
              <button
                className="light"
                disabled={busy || !next}
                onClick={() => next && run(() => load(undefined, filter, [...cursors, next]))}
              >
                Older
              </button>
            </div>
          )}
        </article>
        {!order && (
          <article className="empty order-placeholder">
            {loading || busy
              ? 'Loading order details…'
              : visible.length
                ? 'Select an order to see its details.'
                : 'No order selected.'}
          </article>
        )}
        {order && (
          <article className="order-detail" ref={detailPanel}>
            <div className="row">
              <h2>
                {title(order.mode)} {short(order.id)}
              </h2>
              <em className={order.status}>{title(order.status)}</em>
            </div>
            <p className="customer">{order.customerName}</p>
            <small className="order-id">{order.id}</small>
            <p className="due">
              <Icon name="clock" />
              Due {date(order.fulfillmentAt, order.timezone)} · {order.timezone}
            </p>
            {order.status === 'pending' && order.autoRejectAt && (
              <p>Automatic rejection due {date(order.autoRejectAt, order.timezone)}</p>
            )}
            <section>
              {order.lines.map((l) => (
                <div className="row" key={l.itemId}>
                  <span>
                    {l.quantity} × {l.name}
                  </span>
                  <span>{money(l.lineCents)}</span>
                </div>
              ))}
              {order.mode === 'delivery' && (
                <div className="row">
                  <span>Delivery fee</span>
                  {money(order.feeCents)}
                </div>
              )}
              <div className="row">
                <b>Total</b>
                <b>{money(order.totalCents)}</b>
              </div>
            </section>
            {order.note && (
              <p className="note">
                <b>Order note</b> {order.note}
              </p>
            )}
            <div className="actions">
              {order.allowedActions.map((action) => (
                <button
                  key={action}
                  disabled={busy}
                  className={['reject', 'cancel', 'fail'].includes(action) ? 'danger' : ''}
                  onClick={() => {
                    if (
                      ['reject', 'cancel', 'fail'].includes(action) &&
                      !confirm(title(action) + ' ' + short(order.id) + '?')
                    )
                      return
                    run(async () => {
                      await api.actOnOrder(order.id, { action, expectedVersion: order.version })
                      await load(order.id)
                    })
                  }}
                >
                  {action === 'start'
                    ? 'Start preparing'
                    : action === 'ready'
                      ? 'Mark ready'
                      : title(action)}
                </button>
              ))}
              <button className="light" onClick={() => ask('Inspect order ' + order.id)}>
                <Icon name="Assistant" />
                Ask assistant
              </button>
            </div>
            <Collapsible.Root key={order.id} className="order-history">
              <Collapsible.Trigger className="history-trigger" aria-label="Order history">
                Order history <Icon name="chevron" />
              </Collapsible.Trigger>
              <Collapsible.Content>
                <small>{order.timezone}</small>
                {order.events.map((e) => (
                  <div className="row event" key={e.version}>
                    <span>
                      <b>{eventLabel(e)}</b>
                      <small>{eventSource(e)}</small>
                    </span>
                    <time dateTime={e.occurredAt}>{date(e.occurredAt, order.timezone)}</time>
                  </div>
                ))}
              </Collapsible.Content>
            </Collapsible.Root>
          </article>
        )}
      </div>
    </>
  )
}

const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
const switches = ['acceptingOrders', 'autoAccept', 'pickupEnabled', 'deliveryEnabled'] as const
const numbers = [
  'prepMinutes',
  'autoRejectAfterMinutes',
  'pickupMinimumCents',
  'deliveryMinimumCents',
  'deliveryFeeCents',
] as const
function DayHours({ day, hours }: { day: number; hours: api.OpeningWindow }) {
  const [closed, setClosed] = useState(!hours)
  const name = weekdays[day]
  return (
    <div className="day">
      <strong>{name.slice(0, 3)}</strong>
      <input
        aria-label={'Open ' + name}
        name={'open' + day}
        required
        disabled={closed}
        pattern="([01][0-9]|2[0-3]):[0-5][0-9]"
        title="Use 24-hour time, for example 09:30."
        defaultValue={hours?.open ?? '11:00'}
      />
      <input
        aria-label={'Close ' + name}
        name={'close' + day}
        required
        disabled={closed}
        pattern="([01][0-9]|2[0-3]):[0-5][0-9]|24:00"
        title="Use 24-hour time, for example 22:00 or 24:00."
        defaultValue={hours?.close ?? '22:00'}
      />
      <label>
        <input
          type="checkbox"
          aria-label={name + ' closed'}
          name={'closed' + day}
          checked={closed}
          onChange={(event) => setClosed(event.target.checked)}
        />{' '}
        Closed
      </label>
    </div>
  )
}

function Settings() {
  const [{ saved, formRevision }, setForm] = useState<{
    saved?: api.Settings
    formRevision: number
  }>({ formRevision: 0 })
  const [message, notice] = useState('')
  const { busy, error, run, clearError } = useTask()
  function showSettings(saved: api.Settings) {
    setForm(({ formRevision }) => ({ saved, formRevision: formRevision + 1 }))
  }
  function load() {
    notice('')
    run(async () => showSettings(await api.getSettings()))
  }
  useEffect(load, [])
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!saved) return
    const data = new FormData(e.currentTarget),
      patch: api.SettingsPatch = { timezone: String(data.get('timezone')) }
    for (const k of switches) patch[k] = data.has(k)
    for (const k of numbers) patch[k] = Math.round(Number(data.get(k)) * (k.endsWith('Cents') ? 100 : 1))
    patch.hours = saved.hours.map((_, i) =>
      data.has('closed' + i)
        ? null
        : { open: String(data.get('open' + i)), close: String(data.get('close' + i)) },
    )
    notice('')
    run(async () => {
      showSettings(await api.updateSettings({ patch, expectedVersion: saved.version }))
      notice('Settings saved.')
    })
  }
  return (
    <>
      <div className="row">
        <h1>Settings</h1>
        <button className="light" disabled={busy} onClick={load}>
          <Icon name="refresh" />
          Reload
        </button>
      </div>
      {!saved && error}
      {saved && (
        <form
          key={formRevision}
          onSubmit={save}
          className="columns settings"
          onInput={() => {
            notice('')
            clearError()
          }}
        >
          <article>
            <h2>Order intake</h2>
            {switches.map((k) => (
              <label className="row toggle" key={k}>
                {title(k)}
                <input type="checkbox" name={k} defaultChecked={saved[k]} />
              </label>
            ))}
            <section>
              <h2>Timing & pricing</h2>
              <label>
                Time zone
                <input required maxLength={100} name="timezone" defaultValue={saved.timezone} />
              </label>
              {numbers.map((k) => {
                const euros = k.endsWith('Cents')
                return (
                  <label key={k}>
                    {title(k)} {euros && '(€)'}
                    <input
                      required
                      type="number"
                      name={k}
                      min="0"
                      max={!euros ? 1440 : k === 'deliveryFeeCents' ? 1000 : 4950000}
                      step={euros ? '0.01' : '1'}
                      defaultValue={euros ? (saved[k] / 100).toFixed(2) : saved[k]}
                    />
                  </label>
                )
              })}
              <small>Automatic rejection applies to new pending orders.</small>
            </section>
          </article>
          <article className="weekly-hours">
            <h2>Weekly hours</h2>
            <p>
              A closing time earlier than opening continues into the next day. Use 24:00 for midnight.
            </p>
            <div className="day headings" aria-hidden="true">
              <span>Day</span>
              <span>Opens</span>
              <span>Closes</span>
              <span />
            </div>
            {saved.hours.map((hours, day) => (
              <DayHours day={day} hours={hours} key={day} />
            ))}
          </article>
          <footer className="settings-actions">
            <div className="save-feedback">
              {error}
              {message && <p role="status">{message}</p>}
            </div>
            <button type="submit" disabled={busy}>
              Save settings
            </button>
          </footer>
        </form>
      )}
    </>
  )
}

type Decision = api.Decision['decision']
type Exchange = {
  input: string
  response: api.AssistantReply
  // The recorded result of the operator's decision, or the decision to retry when it is unknown.
  decided?: string
  retry?: Decision
}
const span = (window: api.OpeningWindow) => (window ? window.open + '–' + window.close : 'Closed')
// The rows of a settings proposal: each changed setting, and each changed weekday of the hours.
function changes({ command, before }: api.Proposal) {
  if (command.kind !== 'settings') return []
  return Object.entries(command.patch).flatMap(([key, value]) => {
    if (key !== 'hours') return [[title(key), print(key, before[key]), print(key, value)]]
    const old = before.hours as api.OpeningWindow[]
    return (value as api.OpeningWindow[]).flatMap((window, day) =>
      span(old[day]) === span(window) ? [] : [[weekdays[day], span(old[day]), span(window)]],
    )
  })
}
const endings: Partial<Record<api.AssistantReply['outcome'], string>> = {
  clarification: 'Needs your answer',
  failed: 'Failed',
  stopped: 'Stopped at the step limit',
}

function decisionOutcome(id: string, receipt: api.ProposalReceipt) {
  if (receipt?.id !== id) return
  switch (receipt.state) {
    case 'confirmed':
      if (
        receipt.resultVersion !== null &&
        Number.isInteger(receipt.resultVersion) &&
        receipt.resultVersion > 0
      )
        return 'Confirmed · Version ' + receipt.resultVersion
      return
    case 'declined':
      return 'Declined'
    case 'stale':
      return 'Out of date. Request a new proposal.'
    case 'expired':
      return 'Expired. Request a new proposal.'
  }
}

async function submitDecision(id: string, decision: Decision) {
  try {
    const receipt = await api.decideProposal(id, { decision }, { signal: AbortSignal.timeout(15_000) })
    const outcome = decisionOutcome(id, receipt)
    if (outcome) return outcome
  } catch (error) {
    if (error instanceof ApiError && error.code === 'VERSION_CONFLICT')
      return 'Out of date. Request a new proposal.'
    if (error instanceof ApiError && error.code === 'EXPIRED') return 'Expired. Request a new proposal.'
  }

  // A missing response can follow a commit. Check this exact receipt once without writing.
  try {
    const receipt = await api.getProposal(id, { signal: AbortSignal.timeout(10_000) })
    return decisionOutcome(id, receipt)
  } catch {
    return undefined
  }
}

function Assistant({
  name,
  active,
  prompt,
  clear,
  changed,
}: {
  name: string
  active: boolean
  prompt: string
  clear: () => void
  changed: () => void
}) {
  const [text, setText] = useState(''),
    [history, setHistory] = useState<Exchange[]>([]),
    [conversationId, setConversation] = useState<string>()
  const { run, error, busy } = useTask()
  useEffect(() => {
    if (prompt) {
      setText(prompt)
      clear()
    }
  }, [prompt])
  const pending = history.some((h) => h.response.proposal && !h.decided)
  const latest = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!active || !latest.current) return
    if (
      pending ||
      history[0]?.decided ||
      latest.current.getBoundingClientRect().top > window.innerHeight - 140
    )
      latest.current.scrollIntoView({ block: 'nearest' })
  }, [active, history, pending])
  function submit(e: FormEvent) {
    e.preventDefault()
    if (pending || busy || !text.trim()) return
    run(async () => {
      const response = await api.askAssistant({ message: text, conversationId })
      setConversation(response.conversationId)
      setHistory((h) => [{ input: text, response }, ...h])
      setText('')
    })
  }
  function decide(id: string, decision: Decision) {
    run(async () => {
      const decided = await submitDecision(id, decision)
      setHistory((entries) =>
        entries.map((entry) =>
          entry.response.proposal?.id === id
            ? { ...entry, decided, retry: decided ? undefined : decision }
            : entry,
        ),
      )
      if (decided) changed()
    })
  }
  return (
    <div className="chat">
      <div className="row">
        <h1>Operations assistant</h1>
        <button
          className="light"
          disabled={busy || pending || !history.length}
          onClick={() => {
            setConversation(undefined)
            setHistory([])
          }}
        >
          New conversation
        </button>
      </div>
      <article>
        <p>
          Ask about ordering or request a change at {name}. Nothing changes until you confirm a proposal.
        </p>
        <div className="actions">
          {[
            "Why can't customers place delivery orders right now?",
            'Set the delivery minimum to €20 and the fee to €3.50. Leave pickup unchanged.',
            'Which orders are active?',
          ].map((s, i) => (
            <button className="light" key={s} disabled={busy || pending} onClick={() => setText(s)}>
              {['Check delivery', 'Adjust pricing', 'Active orders'][i]}
            </button>
          ))}
        </div>
        <form onSubmit={submit}>
          <textarea
            aria-label="Message"
            placeholder="Ask about this restaurant…"
            maxLength={1500}
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={busy || pending}
          />
          <div className="row">
            <small>
              {pending ? 'Review the pending change first.' : 'Follow-ups continue this conversation.'}
            </small>
            <button disabled={busy || pending || !text.trim()}>
              {busy ? 'Working…' : 'Send'}
              <Icon name="send" />
            </button>
          </div>
        </form>
        {error}
      </article>
      {history.map(({ input, response, decided, retry }, i) => {
        const p = response.proposal
        return (
          <article ref={i === 0 ? latest : undefined} key={history.length - i}>
            <strong>{input}</strong>
            <p className="reply">{response.message}</p>
            {endings[response.outcome] && <small className="ending">{endings[response.outcome]}</small>}
            {p && (
              <section className="review">
                <h2>
                  {name} · {decided ? 'Decision' : 'Review'}
                </h2>
                <small>
                  {decided
                    ? 'Reviewed version ' + p.expectedVersion
                    : 'Version ' + p.expectedVersion + ' · Expires ' + date(p.expiresAt, 'UTC') + ' UTC'}
                </small>
                {p.command.kind === 'settings' ? (
                  changes(p).map(([label, before, after]) => (
                    <div className="row" key={label}>
                      <span>{label}</span>
                      <b>
                        {before} → {after}
                      </b>
                    </div>
                  ))
                ) : (
                  <p>
                    {title(p.command.action)} order {p.command.orderId}
                    <br />
                    {String(p.before.status)} → {String(p.before.next)}
                  </p>
                )}
                {decided ? (
                  <b role="status" className={decided.startsWith('Confirmed') ? '' : 'unapplied'}>
                    {decided}
                  </b>
                ) : busy ? (
                  <p role="status">Checking the decision…</p>
                ) : retry ? (
                  <>
                    <p role="alert">
                      Outcome unverified. Retry the same decision to apply it once or retrieve its saved
                      result.
                    </p>
                    <button disabled={busy} onClick={() => decide(p.id, retry)}>
                      {retry === 'confirm' ? 'Retry confirmation' : 'Retry decline'}
                    </button>
                  </>
                ) : (
                  <div className="actions">
                    <button disabled={busy} onClick={() => decide(p.id, 'confirm')}>
                      Confirm change
                    </button>
                    <button className="light" disabled={busy} onClick={() => decide(p.id, 'decline')}>
                      Decline
                    </button>
                  </div>
                )}
              </section>
            )}
            <details>
              <summary>
                {response.steps.length
                  ? 'Steps · ' + response.steps.map((step) => step.tool).join(' → ')
                  : 'No tool calls'}
              </summary>
              <pre>{JSON.stringify(response.steps, null, 2)}</pre>
            </details>
          </article>
        )
      })}
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
