import type { Command, Patch, Schedule } from './schema'
import type { diagnose } from './service'

// How settings and proposals read to the operator and to the model: in a proposal, in a refusal
// and in a tool result.

export const weekdays = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const
// An order ID as it appears in text.
export const uuid = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi
const currency = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'EUR' })
export const euros = (cents: number) => currency.format(cents / 100)
export const label: Record<keyof Patch, string> = {
  acceptingOrders: 'order intake',
  pickupEnabled: 'pickup',
  deliveryEnabled: 'delivery',
  timezone: 'the time zone',
  hours: 'opening hours',
  prepMinutes: 'preparation time',
  pickupMinimumCents: 'the pickup minimum',
  deliveryMinimumCents: 'the delivery minimum',
  deliveryFeeCents: 'the delivery fee',
  autoAccept: 'auto-accept',
  autoRejectAfterMinutes: 'the automatic rejection deadline',
}
export const onOff = (value: unknown) => (value ? 'on' : 'off')
export function show(key: keyof Patch, value: unknown) {
  if (typeof value === 'boolean') return onOff(value)
  if (key.endsWith('Cents')) return euros(Number(value))
  return key.endsWith('Minutes') ? value + ' min' : String(value)
}
export const span = (window: Schedule[number]) => (window ? window.open + '–' + window.close : 'closed')
export const title = (word: string) => word[0].toUpperCase() + word.slice(1)

// Report only what checkout checked, including the resolved basket after filtering.
export function describeDiagnosis({ checks, basket }: Awaited<ReturnType<typeof diagnose>>) {
  const items = basket?.map(({ name, quantity }) => `${quantity} × ${name}`).join(', ')
  return checks
    .map(({ mode, canOrder, blockers, minimumCents }) => {
      const verdict = canOrder ? 'can' : 'cannot'
      const minimum =
        canOrder && !items && minimumCents > 0 ? ` Minimum before fees: ${euros(minimumCents)}.` : ''
      return [
        `${title(mode)}: customers ${verdict} order now.`,
        ...blockers.map(({ message }) => message),
        items ? `Checked basket: ${items}.` : `No basket checked.${minimum}`,
      ].join(' ')
    })
    .join('\n')
}

// The sentence an operator or API client reads next to the structured proposal.
export function describe(command: Command, before: Record<string, unknown>) {
  if (command.kind === 'order')
    return `${command.action} order ${command.orderId} (${before.status} → ${before.next})`
  const { patch } = command
  return (Object.keys(patch) as (keyof Patch)[])
    .flatMap((key) => {
      if (key !== 'hours') return `${label[key]} ${show(key, before[key])} → ${show(key, patch[key])}`
      const old = before.hours as Schedule
      return patch.hours!.flatMap((window, day) =>
        span(old[day]) === span(window)
          ? []
          : `${title(weekdays[day])} ${span(old[day])} → ${span(window)}`,
      )
    })
    .join('; ')
}
// Why the settings schema rejects a value, from its first issue.
export function invalid(
  key: keyof Patch,
  issue: { code: string; maximum?: unknown; minimum?: unknown },
) {
  const name = title(label[key])
  if (issue.code === 'too_big') return `${name} can be at most ${show(key, issue.maximum)}.`
  if (issue.code === 'too_small') return `${name} must be at least ${show(key, issue.minimum)}.`
  return `${name} is not valid.`
}
