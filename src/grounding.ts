import { Problem } from './policy'
import { actions, type Action, type Patch, type Schedule, type Settings } from './schema'
import { label, onOff, show, span, title, uuid, weekdays } from './wording'

// A proposal must be traceable to the operator's own words. These checks look only for that
// evidence: the setting or action is asked for, and each new number, time, weekday, zone or on/off
// direction was written by the operator. They can narrow or refuse a model call, never add to it.
// They match words, not meaning, so they lower the number of wrong proposals without ruling one
// out. The guarantee is the operator's review of the exact change before it applies.

const refuse = (reason: string): never => {
  throw new Problem(422, 'NOT_GROUNDED', 'Not proposed. ' + reason)
}

const protective = new RegExp(
  // "Keep pickup as it is" ends in the phrase. "Pause ordering as it is too busy" does not.
  '\\b(?:leave|leaving|unchanged|untouched|no changes?)\\b|\\bas (?:it is|they are|is)(?=\\W*$)|' +
    // "Stay open until midnight" asks for a change. "The fee stays" does not.
    '\\b(?:keep|keeping|stays?|remains?)\\b(?!\\s+(?:\\w+\\s+){0,2}(?:open|closed|shut)\\b)|' +
    '\\bwithout (?:changing|touching|affecting|altering)\\b|' +
    "(?:\\b(?:not|never|no need to)|(?:do|does|did|should|must|ca|could|would|wo)n['’]?t) (?:be )?" +
    '(?:chang|touch|modif|alter|adjust|updat|edit|set\\b|rais|lower|increas|decreas|reduc|mak|mov)',
)
const day = [
  'mon(?:day)?',
  'tue(?:s|sday)?',
  'wed(?:nesday)?',
  'thu(?:r|rs|rsday)?',
  'fri(?:day)?',
  'sat(?:urday)?',
  'sun(?:day)?',
]
const weekday = `(?:${day.join('|')})s?\\b`
export const sentences = (text: string) => text.toLowerCase().split(/(?<=[.!?;])\s+|\n+/)
// A clause ends at a comma or a conjunction. "Every day but Sunday" stays one clause, and a part
// that only names weekdays continues the clause before it: "close on Saturdays and Sundays".
const clauseEnd = new RegExp(
  `(?<!\\d),\\s*|,\\s+|\\s+(?:but(?! ${weekday})|while|and|then)\\s+|\\s+(?=without\\b)`,
)
const dayList = new RegExp(`^(?:\\W|on\\b|${weekday})*$`)
const clauses = (sentence: string) =>
  sentence
    .split(clauseEnd)
    .reduce<string[]>(
      (all, part) =>
        all.length && dayList.test(part)
          ? [...all.slice(0, -1), `${all.at(-1)} ${part}`]
          : [...all, part],
      [],
    )
// What the operator wrote. `parts` are the clauses that request something: those of the current
// message (`own`) after those of the exchange it follows up on. `kept` are the current clauses
// that ask to keep something, which name a setting without requesting a change to it. `sentences`
// and `text` hold the requesting clauses by sentence and as one string. `message` is the current
// message in full.
export type Evidence = {
  parts: string[]
  fragments: string[]
  own: string[]
  kept: string[]
  sentences: string[]
  text: string
  message: string
}
export function evidence(message: string, earlier: string[] = []): Evidence {
  const asks = (part: string) => !protective.test(part)
  const current = sentences(message).map(clauses)
  const requests = [...earlier.flatMap(sentences).map(clauses), ...current].map((sentence) =>
    sentence.filter(asks),
  )
  const parts = requests.flat()
  return {
    parts,
    // Keep the original boundaries for hours. The merged clauses can attach a bare Friday
    // to the preceding time in "Thursday at 21:30, Friday and Saturday at 23:00".
    get fragments() {
      return [...earlier, message].flatMap(sentences).flatMap(hourFragments)
    },
    own: current.flat().filter(asks),
    kept: current.flat().filter((part) => !asks(part)),
    sentences: requests.map((sentence) => sentence.join(' ')),
    text: parts.join(' '),
    message: message.toLowerCase(),
  }
}

const units =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  )
const tens = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ')
// A number in words up to ninety-nine: "twelve", "twenty" or "twenty-five".
const worded = `(?:${tens.join('|')})(?:[- ](?:${units.slice(1, 10).join('|')}))?|${units.join('|')}`
function worth(word: string) {
  const [first, second] = word.split(/[- ]/)
  const ten = tens.indexOf(first)
  return ten < 0 ? units.indexOf(first) : 20 + 10 * ten + (second ? units.indexOf(second) : 0)
}
const anyDay = '(' + day.join('|') + ')s?'
const dayRange = new RegExp(`\\b${anyDay}\\s*(?:-|–|to|through|thru|until|till)\\s*${anyDay}\\b`, 'g')
const dayIndex = (word: string) => day.findIndex((name) => new RegExp('^' + name + 's?$').test(word))

// A confirmed change applies at once and stays. So a request for a later time or under a condition
// is refused, and so is a settings change for one day or a limited period.
const deferred = new RegExp(
  '\\b(?:tomorrow|later|next (?:week|month|year)|starting (?:on|from|next)|from next|as of|effective|' +
    'in (?:\\d+|an?|a few) (?:minutes?|mins?|hours?|days?)|' +
    `after(?!\\s+(?:\\d|an?\\b|half\\b|${worded})))\\b`,
)
const conditional = /\b(?:if|unless|once|when(?:ever)?|as soon as)\b/
// "For 30 minutes", "for the next hour", "for the rest of the week" and "for the day". Not "the
// hours for weekends", which is a weekly schedule.
const count = `(?:\\d+|an?|a few|a couple of|half an?|${worded}) `
const period = new RegExp(
  `\\b(?:today|tonight|this (?:morning|afternoon|evening|week|weekend|month|${anyDay})|` +
    `for (?:${count}|(?:the )?(?:next|rest of(?: the)?) (?:${count})?)` +
    '(?:minutes?|mins?|hours?|hrs?|days?|nights?|evenings?|weeks?|weekends?|months?)|' +
    'for the (?:day|night|evening))\\b',
)
// A weekday or a time of day.
const dated = new RegExp(
  `\\b(?:${anyDay}|\\d{1,2}(?::\\d{2})?\\s?[ap]\\.?m\\.?|\\d{1,2}:\\d{2}|noon|midnight)(?!\\w)`,
)
const later =
  'The request asks for a later time or sets a condition, and a confirmed change applies immediately.'
const temporary =
  'The request limits the change to a day or a period, and a confirmed change stays until it is changed back.'
// A question is not an instruction, whether it weighs a change or asks about the restaurant.
const question =
  /^(?:should|shall|what if|what happens if|what would happen if|do you think)\b|^(?:is|are|was|were|does|did|do (?:we|you|they)|would it|will it|what|why|how|which|who)\b.*\?$/s
const asking = 'The request is a question. It does not ask for a change.'
// Not delays: "open later on Mondays" and "an hour later" compare times, and "as soon as possible",
// "at once" and "starting today" mean now.
const immediate =
  /\b(?:open|clos|start|end|finish)(?:e|es|s|ing)?\s+later\b|\b(?:hours?|minutes?|mins?)\s+later\b|\bas soon as (?:possible|you can)\b|\bat once\b|\b(?:effective|starting|from|as of) (?:immediately|now|today|tonight)\b/g
// Refuses any proposal for a message that does not ask for a change to apply now and to stay.
// `patch` is the settings change proposed. An order action is a single event, so only a settings
// change can be limited to a period or tied to a weekday.
function checkIntent(e: Evidence, patch?: Patch) {
  let message = e.message.replace(immediate, ' ')
  // "Ready in 25 minutes" and "pending for 10 minutes" state the proposed duration, not a time.
  for (const minutes of [patch?.prepMinutes, patch?.autoRejectAfterMinutes])
    if (minutes !== undefined)
      message = message.replace(new RegExp(`\\b(?:in|for) ${minutes} (?:minutes?|mins?)\\b`), ' ')
  // An automatic rule is worded with its condition: "reject orders if nobody accepts them in time".
  const rules = patch && ('autoAccept' in patch || 'autoRejectAfterMinutes' in patch)
  const unruled = sentences(message).filter((sentence) => !(rules && automated([sentence])))
  if (deferred.test(message) || conditional.test(unruled.join(' '))) refuse(later)
  if (patch && period.test(message)) refuse(temporary)
  // A weekday or a clock time dates a change to any setting but the opening hours. A change to
  // both is read as weekly only when the operator's words are about opening or closing.
  const weekly = patch && 'hours' in patch && (Object.keys(patch).length === 1 || opening.test(e.text))
  if (patch && !weekly && dated.test(message)) refuse(later)
  if (question.test(e.message.trim())) refuse(asking)
}

const any = (word: RegExp) => (texts: string[]) => texts.some((text) => word.test(text))
const pickup = /\bpick[- ]?ups?\b|\bcollect(?:ion)?\b|\btake[- ]?(?:away|out)\b|\bboth\b/
const delivery = /\bdeliver(?:y|ies)\b|\bboth\b/
const minimum = /\bminimums?\b|\bmin\b|\bat least\b/
const fee = /\bfees?\b|\bcharg|\bfree\b/
const cost = /\bcosts?\b|\bpa(?:y|ys|id)\b|\bpric/
// "Customers pay €4 for delivery" names the fee, unless the clause is about a minimum.
const priced = (part: string) =>
  fee.test(part) || (delivery.test(part) && cost.test(part) && !minimum.test(part))
const automatic =
  /\bauto\w*[- ]?(?:\w+ ){0,2}(?:accept|approv|reject|declin)\w*|\b(?:accept|reject)\w* (?:\w+ ){0,3}auto\w*/g
// A clause about a service's minimum, fee or hours does not ask to switch the service on or off.
const service = (word: RegExp) => (parts: string[]) =>
  parts.some(
    (part) => word.test(part) && ![minimum, fee, /\bhours?\b/].some((other) => other.test(part)),
  )
// Whether the operator's words name this service type.
export const mentions = (mode: 'pickup' | 'delivery', e: Evidence) =>
  (mode === 'pickup' ? pickup : delivery).test(e.text)
// A minimum belongs to the service named with it. One named without a service takes the service
// from elsewhere in the exchange, as in the answer "delivery" to "which minimum?".
const minimumOf = (word: RegExp) => (texts: string[]) => {
  const about = texts.filter((text) => minimum.test(text))
  const served = about.some((text) => pickup.test(text) || delivery.test(text))
  return about.some((text) => word.test(text)) || (about.length > 0 && !served && any(word)(texts))
}
// Words about opening hours, apart from the weekdays.
const opening = /\bopen|\bclos|\bshut|\bschedule|(?<!\d\s?)\bhours\b/
// Whether some clause names the setting. A minimum is matched by sentence instead: see `requested`.
const names: Record<keyof Patch, (parts: string[]) => boolean> = {
  // "Stop taking delivery orders" is about delivery, not about all ordering.
  acceptingOrders: (parts) =>
    any(
      /\bpaus|\bresum|\bintake\b|\bordering\b|\b(?:tak|accept|receiv)\w* (?:(?!pick|deliver|collect)\w+ )?orders\b|\b(?:new|all) orders\b/,
    )(parts.map((part) => part.replace(automatic, ''))),
  pickupEnabled: service(pickup),
  deliveryEnabled: service(delivery),
  timezone: any(/\btime ?zones?\b|\btz\b/),
  hours: any(new RegExp(`${opening.source}|\\bweek(?:day|end)s?\\b|\\b${anyDay}\\b`)),
  prepMinutes: any(/\bprep|\blead time\b|\bready (?:in|within)\b/),
  pickupMinimumCents: minimumOf(pickup),
  deliveryMinimumCents: minimumOf(delivery),
  deliveryFeeCents: (parts) => parts.some(priced),
  autoAccept: any(/\bauto\w*[- ]?(?:\w+ ){0,2}(?:accept|approv)|\baccept\w* (?:\w+ ){0,3}auto/),
  // A rejection that is automatic or has a time limit: "reject orders nobody accepts within 15 minutes".
  autoRejectAfterMinutes: any(
    /\bauto\w*[- ]?(?:\w+ ){0,2}(?:reject|declin)|\b(?:reject|declin)\w*\b.*\b(?:auto\w*|after|within|minutes?|mins?)\b|\bdeadline|\btime ?out/,
  ),
}
const automated = (texts: string[]) => names.autoAccept(texts) || names.autoRejectAfterMinutes(texts)
const named = (parts: string[]) =>
  parts.some((part) => minimum.test(part)) || Object.values(names).some((name) => name(parts))
// Whether the message names a setting itself. One that does not, such as "make it 25", can only
// refer to the exchange before it.
export const topical = (e: Evidence) => named(e.parts)
// Where the value of a setting is looked for, nearest first: in the clauses naming the setting, in
// the rest of the message, then in the exchange it follows up on. A message that does not name
// the setting gives it a value only in a clause that names no other: after "Update the fee", the
// amount in "Set the pickup minimum to €10" is not the fee.
function scopes(key: keyof Patch, e: Evidence) {
  const own = names[key]([e.own.join(' ')]) ? e.own : e.own.filter((part) => !named([part]))
  const earlier = e.parts.slice(0, e.parts.length - e.own.length)
  return [e.own.filter((part) => names[key]([part])), own, [...earlier, ...own]].map((parts) =>
    parts.join(' '),
  )
}

const on =
  /\b(?:enabl|resum|unpaus|start|allow|activat|reopen|restor|available)|\bon\b(?! hold)|\bagain\b/
const off =
  /\b(?:disabl|paus|stop|deactivat|suspend|halt|block|unavailable|no longer|no more|never|on hold)|\boff\b|\bdo not\b|\bdon['’]?t\b/
function checkSwitch(key: keyof Patch, value: boolean, e: Evidence) {
  const text = scopes(key, e).find((words) => on.test(words) || off.test(words))
  // "Accept orders automatically" names its own direction. Any other switch needs a word for it.
  if (!text && key === 'autoAccept' && value) return
  if (!text) return refuse(`The request does not say whether to turn ${label[key]} on or off.`)
  const wantsOn = on.test(text)
  if (wantsOn !== off.test(text) && value !== wantsOn)
    refuse(`The request asks to turn ${label[key]} ${onOff(wantsOn)}, not ${onOff(value)}.`)
}

const quantity = new RegExp(
  '(?<by>\\b(?:by|add|adding|plus|extra|another|additional)\\s+(?:an?\\s+)?(?:extra\\s+|additional\\s+|another\\s+)?)?' +
    `(?<minus>(?<=^|\\s)[-−])?(?:€|eur\\s)?\\s*(?<number>\\d+(?:[.,]\\d+)?|\\b(?:${worded})\\b)` +
    '\\s*(?<unit>%|percent|(?:euro[- ]?)?cents?\\b|ct\\b|hours?\\b|hrs?\\b)?' +
    '(?<than>(?:\\s*(?:€|euros?|eur|minutes?|mins?))?\\s+(?:more|less|longer|shorter|extra|higher|lower|cheaper|off)\\b)?',
  'g',
)
const up =
  /\b(?:increase|raise|add|adding|plus|more|longer|extra|higher|another|additional|bump|extend)\b/
const down = /\b(?:decrease|reduce|lower|less|shorter|shorten|cut|drop|minus|subtract|cheaper|off)\b/
const nothing = /\bfree\b|\bwaive|\bno\b|\bremov|\bdrop|\bscrap/
// Amounts the operator wrote, in cents or minutes. "by 5", "5 more" and "5 off" are differences,
// not targets. "Free" and "switch it off" mean zero.
function amounts(text: string, kind: 'cents' | 'minutes') {
  const plain = text
    .replace(uuid, ' ')
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ')
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/\bhalf an hour\b/g, '30 minutes')
    .replace(/\ban hour and a half\b/g, '90 minutes')
    .replace(/\ban? hour\b/g, '60 minutes')
  let zero = nothing.test(plain) || off.test(plain)
  const targets: number[] = []
  const differences: number[] = []
  for (const { groups } of plain.matchAll(quantity)) {
    const { by, minus, number, unit = '', than } = groups!
    if (than?.endsWith('off')) zero = nothing.test(plain)
    if (/^(?:%|percent)/.test(unit)) continue
    const size = /^\d/.test(number) ? Number(number.replace(',', '.')) : worth(number)
    const scale = kind === 'cents' ? (unit.includes('c') ? 1 : 100) : unit.startsWith('h') ? 60 : 1
    ;(by || than ? differences : targets).push(Math.round((minus ? -size : size) * scale))
  }
  return { targets: zero ? [0, ...targets] : targets, differences }
}
function checkAmount(key: keyof Patch, value: number, current: number, e: Evidence) {
  const kind = key.endsWith('Cents') ? 'cents' : 'minutes'
  const read = scopes(key, e).map((text) => ({ text, ...amounts(text, kind) }))
  // The nearest text that gives any amount decides, so "the fee to €3.50" is not read as a minimum.
  const { text, targets, differences } =
    read.find((found) => found.targets.length + found.differences.length) ?? read[2]
  const sign = up.test(text) === down.test(text) ? 0 : up.test(text) ? 1 : -1
  const reachable = differences.flatMap((d) => [
    ...(sign >= 0 ? [current + d] : []),
    ...(sign <= 0 ? [current - d] : []),
  ])
  const given = [...new Set([...targets, ...reachable])]
  if (given.includes(value)) return
  refuse(
    given.length
      ? `The request gives ${given.map((v) => show(key, v)).join(' or ')} for ${label[key]}, not ${show(key, value)}. It is ${show(key, current)} now.`
      : `The request does not give a value for ${label[key]}.`,
  )
}
function checkZone(zone: string, text: string) {
  const city = zone.split('/').pop()!.replaceAll('_', ' ')
  if (!text.includes(zone.toLowerCase()) && !text.includes(city.toLowerCase()))
    refuse(`The request does not name the time zone ${zone}.`)
}

// Each time the operator wrote, as the values it can mean. A bare "9" may be 09:00 or 21:00.
function times(text: string) {
  const at = (hour: number, minute = '00') => String(hour % 24).padStart(2, '0') + ':' + minute
  const written: string[][] = []
  if (/\bnoon\b|\bmidday\b/.test(text)) written.push([at(12)])
  if (/\bmidnight\b/.test(text)) written.push([at(0)])
  const clock = /\b(?<hour>\d{1,2})(?:[:.](?<minute>\d{2}))?\s*(?<half>am|pm|a\.m\.|p\.m\.)?/g
  // The 7 in "all 7 days" is a count, not a possible opening or closing time.
  for (const { groups } of text.replace(/\b7(?= days\b)/g, 'seven').matchAll(clock)) {
    const { minute, half } = groups!
    const hour = Number(groups!.hour)
    if (hour > 24) continue
    written.push(
      half
        ? [at(half[0] === 'p' ? (hour % 12) + 12 : hour % 12, minute)]
        : [at(hour, minute), ...(hour >= 1 && hour <= 12 ? [at(hour + 12, minute)] : [])],
    )
  }
  return written
}
const everyDay =
  /\b(?:every ?day|daily|all week|(?:each|all|every) (?:days?|nights?)|rest of the week|every single day|all (?:seven|7) days|(?:seven|7) days a week)\b/

// One time can serve a list in either order: "Monday and Tuesday at 9" or "9 on Monday
// and Tuesday". Keep separate times separate, even when joined by "and".
const endsWithDay = new RegExp(`\\b${weekday}$`)
const startsWithDay = new RegExp(`^(?:on )?${weekday}`)
function joinDayLists(fragments: string[]) {
  const parts: string[] = []
  for (const part of fragments) {
    const last = parts.at(-1)
    if (
      last &&
      endsWithDay.test(last) &&
      startsWithDay.test(part) &&
      (!times(last).length || !times(part).length)
    ) {
      parts[parts.length - 1] += ' ' + part
    } else parts.push(part)
  }
  return parts
}
function hourFragments(sentence: string) {
  // Resolve "Tuesday and Wednesday" first. A comma can continue a list or start a new time.
  const groups = sentence.split(/,\s*(?:and\s+)?/).flatMap((phrase) => {
    const parts = phrase.split(clauseEnd).filter((part) => part && !protective.test(part))
    return joinDayLists(parts)
  })
  return joinDayLists(groups)
}
// The weekdays a text names.
function weekdaysIn(text: string) {
  const found = new Set<number>()
  if (/\bweekdays?\b/.test(text)) for (const d of [0, 1, 2, 3, 4]) found.add(d)
  if (/\bweekends?\b/.test(text)) found.add(5).add(6)
  for (const [, first, last] of text.matchAll(dayRange)) {
    const end = dayIndex(last)
    for (let d = dayIndex(first); ; d = (d + 1) % 7) {
      found.add(d)
      if (d === end) break
    }
  }
  for (const [, word] of text.matchAll(new RegExp(`\\b${anyDay}\\b`, 'g'))) found.add(dayIndex(word))
  return found
}
const except = new RegExp(
  `\\b(?:except|excluding|apart from|other than|not(?= (?:on )?${weekday})|` +
    `(?<=\\b(?:days?|daily|week|nights?) )but(?= ${weekday}))`,
)
// The weekdays a request covers, or undefined when it speaks about the whole week: it names none,
// or says "every day". The weekdays from "except", "not on" or "every day but" to the end of the
// sentence are not covered, unless they come with a time of their own: "every day but Sunday at
// 18:00".
function days(text: string) {
  const [asked, ...after] = text.split(except)
  const [rest, ...others] = sentences(after.join(' '))
  const excepted = weekdaysIn(times(rest).length ? '' : rest)
  const named = weekdaysIn([asked, ...(excepted.size ? [] : [rest]), ...others].join(' '))
  // "Other days" can complement a named day. "Every other day" alone names no schedule.
  const week = !named.size || everyDay.test(asked) || /\bother (?:days?|nights?)\b/.test(asked)
  if (week && !excepted.size) return
  return new Set((week ? [0, 1, 2, 3, 4, 5, 6] : [...named]).filter((d) => !excepted.has(d)))
}
// Keeps the changes to weekdays the operator spoke about and checks their times.
function requestedHours(next: Schedule, current: Schedule, e: Evidence): Schedule {
  const request = e.sentences.join('\n')
  // Check what the operator named before expanding exceptions or "all other days".
  if (!weekdaysIn(request).size && !everyDay.test(request))
    refuse('The request does not say which days. Name the weekdays, or say every day.')

  const covered = days(request)
  const kept = weekdaysIn(e.kept.join(' '))
  const written = times(e.text)
  const given = new Set(written.flat())
  const oneTime = new Set(written.map(String)).size === 1
  // A time without a weekday can apply to any requested day. A day with no time beside
  // it still uses the whole request, as in a reply to a clarification.
  const shared = new Set<string>()
  const byDay = new Map<number, Set<string>>()
  for (const fragment of e.fragments) {
    const values = times(fragment).flat()
    if (!values.length) continue
    const named = weekdaysIn(fragment)
    if (!named.size || everyDay.test(fragment)) {
      for (const time of values) shared.add(time)
    } else {
      for (const day of named) byDay.set(day, new Set([...(byDay.get(day) ?? []), ...values]))
    }
  }
  // A clause closes a day only when it says so without a time: "close at 20:00" sets a closing
  // time, and "close early" asks for one. It closes the weekdays it names, or any weekday when no
  // clause sets a closing time.
  const aboutClosing = e.parts.filter((part) =>
    /\bclos|\bshut|\b(?:not|never|no longer) open|n['’]t open/.test(part),
  )
  const closing = aboutClosing.filter(
    (part) => !times(part).length && !/\b(?:early|earlier|late|later)\b/.test(part),
  )
  const untimed = closing.length === aboutClosing.length
  const asked = next.map((window, i) => {
    const now = current[i]
    if (span(window) === span(now) || (covered && !covered.has(i)) || kept.has(i)) return now
    const name = title(weekdays[i])
    if (!window) {
      if (!closing.some((part) => days(part)?.has(i) ?? untimed))
        refuse(`The request does not ask to close on ${name}.`)
      return window
    }
    const changed = (['open', 'close'] as const).filter((side) => window[side] !== now?.[side])
    const allowed = byDay.get(i) ?? given
    const [invented, ...others] = changed.filter((side) => {
      const time = window[side].replace('24:', '00:')
      return !allowed.has(time) && !shared.has(time)
    })
    // One written time fills one side of a window, so a side the model made up keeps its value.
    if (invented && !others.length && changed.length === 2 && oneTime && now)
      return { ...window, [invented]: now[invented] }
    if (invented) refuse(`The request does not give ${window[invented]} for ${name}.`)
    return window
  })
  if (asked.every((window, i) => span(window) === span(current[i])))
    refuse(
      covered
        ? `The request is about ${[...covered].map((d) => title(weekdays[d])).join(', ')}, and this would change other weekdays.`
        : 'The request asks to keep the weekdays this would change.',
    )
  return asked
}

// A separate clause may give another setting a value. Mention it for review without
// adding it to the proposal. A shared clause like "pause delivery" can name two switches.
function missingSettings(proposed: Patch, current: Settings, e: Evidence) {
  const keys = Object.keys(names) as (keyof Patch)[]
  const unambiguous = e.own.filter((part) => keys.filter((key) => names[key]([part])).length === 1)
  const missing: string[] = []
  for (const key of keys) {
    if (key in proposed || names[key](e.kept)) continue
    const given = unambiguous.some((part) => {
      if (!names[key]([part])) return false
      if (key === 'hours') return times(part).length || weekdaysIn(part).size
      if (typeof current[key] === 'boolean') return on.test(part) || off.test(part)
      if (typeof current[key] !== 'number') return false
      const { targets, differences } = amounts(part, key.endsWith('Cents') ? 'cents' : 'minutes')
      return targets.length + differences.length === 1
    })
    if (given) missing.push(label[key])
  }
  return missing
}

// Returns the part of a settings change the operator asked for. Settings they asked to keep are
// left out. So are settings they did not mention, which `omitted` names so that the reply can say
// so. A mentioned setting whose new value they did not give is refused.
export function requested(proposed: Patch, current: Settings, e: Evidence) {
  // A value that already holds is not a change, so it is neither checked nor proposed. Its setting
  // must still be one the operator asked about: an unclear request is not answered "no change".
  const patch: Patch = Object.fromEntries(
    Object.entries(proposed).filter(
      ([key, value]) => JSON.stringify(value) !== JSON.stringify(current[key as keyof Patch]),
    ),
  )
  if (Object.keys(patch).length) checkIntent(e, patch)
  const asked: Patch = {}
  const omitted: string[] = []
  const held: string[] = []
  let unasked = ''
  // A minimum that comes with no service could be either one.
  const unclear =
    minimum.test(e.text) && ![pickup, delivery].some((word) => minimumOf(word)(e.sentences))
  const written = sentences(e.message).flatMap(clauses)
  for (const key of Object.keys(proposed) as (keyof Patch)[]) {
    const isMinimum = key.endsWith('MinimumCents')
    // The last clause that names a setting decides whether to keep it: "orders keep arriving late,
    // turn off delivery" asks for a change. One hours field covers seven days, so a clause that
    // keeps one day must not block another: see `requestedHours`.
    const last = written.findLast((part) => names[key]([part]))
    const kept = key !== 'hours' && (last ? e.kept.includes(last) : names[key](e.kept))
    const reason = kept
      ? `The request asks to keep ${label[key]} unchanged.`
      : names[key](isMinimum ? e.sentences : e.parts)
        ? ''
        : isMinimum && unclear
          ? 'The request does not say whether the minimum is for pickup or delivery.'
          : `The request does not ask to change ${label[key]}.`
    unasked ||= reason
    if (reason) {
      // No remark is due where the operator asked to leave the setting or its service alone.
      const mode = key.startsWith('pickup') ? pickup : key.startsWith('delivery') && delivery
      if (key in patch && !kept && !(mode && any(mode)(e.kept))) omitted.push(label[key])
      continue
    }
    if (!(key in patch)) {
      held.push(
        key === 'hours'
          ? 'the opening hours already have these times'
          : `${label[key]} is already ${show(key, current[key])}`,
      )
      continue
    }
    const value = patch[key]
    if (key === 'hours') asked.hours = requestedHours(patch.hours!, current.hours, e)
    else if (key === 'timezone') checkZone(patch.timezone!, e.text)
    else if (typeof value === 'boolean') checkSwitch(key, value, e)
    else checkAmount(key, value as number, current[key] as number, e)
    if (key !== 'hours') Object.assign(asked, { [key]: value })
  }
  if (!Object.keys(asked).length) {
    // The reply states what holds now, which is true even where the model misread the request.
    if (held.length) throw new Problem(409, 'UNCHANGED', `Nothing to change: ${held.join(', ')}.`)
    const mentioned = (Object.keys(names) as (keyof Patch)[]).filter((key) => names[key](e.parts))
    refuse(
      unasked +
        (mentioned.length ? ` It mentions ${mentioned.map((key) => label[key]).join(', ')}.` : ''),
    )
  }
  return { asked, omitted, missing: missingSettings(proposed, current, e) }
}

const verbs: Record<Action, RegExp> = {
  accept: /\baccept|\bapprov|\bconfirm/,
  reject: /\breject|\bdeclin|\brefus|\bdeny|\bturn(?:ed)? down/,
  cancel: /\bcancel|\bvoid|\bcall(?:ed)? off/,
  start: /\bstart|\bbegin|\bbegan|\bprepar|\bcook|\bin progress/,
  ready: /\bready|\bprepared|\bcooked|\bpacked|\bdone\b/,
  dispatch: /\bdispatch|\bsen[dt]\b.*\bout\b|\bout for delivery|\bon (?:its|the) way|\bcourier|\bdriver/,
  complete: /\bcomplet|\bfinish|\bpicked (?:\w+ )?up|\bcollected|\bdelivered|\bhanded|\bdone\b/,
  fail: /\bfail|\bundeliver|\bnot deliver|n['’]t deliver|\bno[- ]show|\blost\b/,
}
// Refuses an order action the operator did not ask for: the verb must be theirs, and not negated.
// The nearest words about any action decide: in a message about several orders the clauses that
// name this one, then the message, then the exchange it follows up on. So "accept A and cancel B"
// does not cancel A, and "do not cancel it" withdraws the request before it.
export function checkAction(action: Action, order: string, e: Evidence) {
  checkIntent(e)
  const several = new Set(e.message.match(uuid)).size > 1
  const nearest =
    [e.own.filter((part) => several && part.includes(order)), e.own].find((parts) =>
      parts.some((part) => actions.some((name) => verbs[name].test(part))),
    ) ?? e.parts
  const asked = actions.filter((name) =>
    nearest.some((part) => {
      const verb = verbs[name].exec(part)
      return verb && !/\b(?:not|never|no need)\b|n['’]t\b/.test(part.slice(0, verb.index))
    }),
  )
  if (!asked.includes(action))
    refuse(
      `The request does not ask for the order action "${action}".` +
        (asked.length ? ` It asks for "${asked.join('" or "')}".` : ''),
    )
}
