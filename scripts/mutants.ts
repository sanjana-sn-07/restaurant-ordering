// Checks the tests themselves. Each entry below seeds one defect into a copy of the source, and the
// run passes only when the tests fail for every one of them.
// Usage: pnpm test:mutants [number ...]
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// File, source text that occurs exactly once, its replacement, and the requirement that then breaks.
// prettier-ignore
const mutants: [file: string, from: string, to: string, defect: string][] = [
  // Eligibility and pricing
  ['src/policy.ts', "  if (!s.acceptingOrders) block('ORDERING_PAUSED', 'New orders are paused.')\n", '', 'paused ordering still takes orders'],
  ['src/policy.ts', "  if (!s[mode === 'delivery' ? 'deliveryEnabled' : 'pickupEnabled'])", '  if (!s.pickupEnabled)', 'delivery follows the pickup switch'],
  ['src/policy.ts', 'return start <= at && at < end', 'return start <= at && at <= end', 'the closing minute counts as open'],
  ['src/policy.ts', 'const w = hours[(day + 7 - offset) % 7]', 'const w = hours[day]', 'a window past midnight ends at midnight'],
  ['src/policy.ts', 'new Date(now.getTime() + s.prepMinutes * 60000)', 'new Date(now.getTime())', 'preparation time is ignored'],
  ['src/policy.ts', 'timeZone: zone,', "timeZone: 'UTC',", 'opening hours are read in UTC'],
  ['src/policy.ts', "const feeCents = mode === 'delivery' ? s.deliveryFeeCents : 0", 'const feeCents = s.deliveryFeeCents', 'pickup pays the delivery fee'],
  ['src/policy.ts', 'if (complete && subtotalCents < minimumCents)', 'if (complete && subtotalCents + feeCents < minimumCents)', 'the fee counts toward the minimum'],
  ['src/policy.ts', 'if (!item?.available) {', 'if (!item) {', 'an unavailable item can be ordered'],
  ['src/service.ts', '.values({ available: true, ...input, restaurantId: c.restaurantId })', '.values({ available: false, ...input, restaurantId: c.restaurantId })', 'a new menu item starts unavailable'],
  ['src/policy.ts', 'if (start === end || (next && end > 1440 + minute(next.open)))', 'if (start === end)', 'overlapping windows are saved'],
  ['src/policy.ts', "      return { accept: 'accepted', reject: 'rejected', cancel: 'cancelled' }", "      return { accept: 'accepted', reject: 'rejected', cancel: 'cancelled', complete: 'completed' }", 'a pending order can be completed'],
  ['src/policy.ts', "      return { complete: 'completed', fail: 'failed' }", "      return { complete: 'completed', fail: 'failed', cancel: 'cancelled' }", 'a dispatched order can be cancelled'],
  ['src/policy.ts', "        : { dispatch: 'dispatched', cancel: 'cancelled' }", "        : { dispatch: 'dispatched', complete: 'completed', cancel: 'cancelled' }", 'a delivery completes without dispatch'],
  // Checkout and retries
  ['src/service.ts', '    if (!samePrice(q, price))', '    if (false)', 'a changed price is accepted silently'],
  ['src/service.ts', '    if (first) return save({ status: 422, error: { ...first, details: facts } })\n', '', 'a stale quote skips the current rules'],
  ['src/service.ts', 'if (first) return save({ status: 422, error: { ...first, details: facts } })', 'if (first) return { status: 422 as const, error: { ...first, details: facts } }', 'a rejection is not stored for its retry key'],
  ['src/service.ts', '...price,\n        status: s.autoAccept', '...price,\n        createdAt: q.createdAt,\n        fulfillmentAt: q.fulfillmentAt,\n        status: s.autoAccept', 'an order keeps the times of its quote'],
  ['src/service.ts', '      if (saved.fingerprint !== fingerprint)', '      if (false)', 'a reused key with other input replays the first order'],
  ['src/service.ts', 'const where = and(eq(submissions.restaurantId, restaurantId), eq(submissions.key, key))', 'const where = eq(submissions.key, key)', 'retry keys collide across restaurants'],
  ['src/service.ts', '    if (used)\n      return save({', '    if (false)\n      return save({', 'a quote can be ordered twice'],
  ['src/service.ts', "status: s.autoAccept ? 'accepted' : 'pending',", "status: 'pending',", 'auto-accept is ignored'],
  ['src/service.ts', 's.autoRejectAfterMinutes * 60000', 's.autoRejectAfterMinutes * 1000', 'the rejection deadline is counted in seconds'],
  ['src/service.ts', "      .where(and(eq(orders.status, 'pending'), lte(orders.autoRejectAt, now.toISOString())))", '      .where(lte(orders.autoRejectAt, now.toISOString()))', 'automatic rejection reaches accepted orders'],
  // Versions, settings and history
  ['src/service.ts', '  versionCheck(o.version, expected)\n', '', 'a stale order action overwrites a newer one'],
  ['src/service.ts', '    versionCheck(s.version, expected)\n', '', 'a stale settings edit overwrites a newer one'],
  ['src/service.ts', '  validateSettings({ ...s, ...patch })\n', '', 'invalid hours or time zones are saved'],
  ['src/service.ts', '    previous: o.status,\n', '    previous: status,\n', 'history records the wrong previous status'],
  ['src/service.ts', '    if (observedVersion !== undefined) versionCheck(s.version, observedVersion)\n', '', 'a proposal is built on outdated settings'],
  // Restaurant isolation
  ['src/service.ts', '  const restaurant = eq(orders.restaurantId, c.restaurantId)', '  const restaurant = undefined', 'the order list spans restaurants'],
  ['src/service.ts', '        .where(and(eq(orders.restaurantId, c.restaurantId), eq(orders.id, id)))', '        .where(eq(orders.id, id))', 'an order is readable across restaurants'],
  ['src/service.ts', '        .where(and(eq(customers.restaurantId, c.restaurantId), eq(customers.id, id)))', '        .where(eq(customers.id, id))', 'a customer is readable across restaurants'],
  ['src/service.ts', '        .where(and(eq(items.restaurantId, c.restaurantId), eq(items.id, id)))', '        .where(eq(items.id, id))', 'a menu item is editable across restaurants'],
  ['src/service.ts', '  return and(eq(proposals.restaurantId, c.restaurantId), eq(proposals.id, id))', '  return eq(proposals.id, id)', 'a proposal is decidable across restaurants'],
  // Request parsing
  ['src/index.ts', "        throw new Problem(400, 'INVALID_INPUT', 'Supply each filter only once.')\n", '        void 0\n', 'a repeated filter is accepted'],
  // Proposals and their outcome
  ['src/service.ts', '    if (p.state === opposite)', '    if (false)', 'a contradictory decision looks successful'],
  ['src/service.ts', "    if (p.state !== 'pending') return p\n", '', 'a repeated confirmation runs again'],
  ['src/service.ts', 'const proposalLifetimeMs = 5 * 60_000', 'const proposalLifetimeMs = 500 * 60_000', 'proposals stay open for hours'],
  ['src/service.ts', '  checkApprovalDeadline(c, expiresAt)\n  versionCheck(o.version, expected)', '  versionCheck(o.version, expected)', 'an order proposal applies after it expired'],
  ['src/service.ts', 'state: proposalState(p, c.clock), resultVersion', 'state: p.state, resultVersion', 'the receipt shows an expired proposal as pending'],
  // Assistant loop
  ['src/assistant.ts', "      if (step.tool === 'diagnoseOrdering')\n", "      if (false)\n", 'the model writes the diagnosis instead of the server'],
  ['src/wording.ts', '...blockers.map(({ message }) => message)', '...blockers.slice(1).map(({ message }) => message)', 'a blocker is missing from the diagnosis'],
  ['src/wording.ts', "const verdict = canOrder ? 'can' : 'cannot'", "const verdict = 'can'", 'a blocked service is reported as orderable'],
  ['src/wording.ts', 'canOrder && !items && minimumCents > 0', 'false', 'an open service omits the minimum when no basket was checked'],
  ['src/service.ts', 'basket: cart?.map(({ name, quantity }) => ({ name, quantity }))', 'basket: undefined', 'the diagnosis loses the resolved basket'],
  ['src/assistant.ts', 'const maxSteps = 5', 'const maxSteps = 6', 'the step bound is raised'],
  ['src/assistant.ts', 'const output = await model(messages, toolSpecs, i === 0)', 'const output = await model(messages, toolSpecs, false)', 'a turn may start without a tool call'],
  ['src/assistant.ts', 'if (!steps.length)', 'if (false)', 'a provider can answer without calling a tool'],
  ['src/assistant.ts', '    if (same)\n', '    if (false)\n', 'a repeated call runs again'],
  ['src/assistant.ts', "        end = ['failed', `${step.tool} failed unexpectedly, so I stopped. This turn changed nothing.`]\n", '', 'a tool failure does not stop the turn'],
  ['src/assistant.ts', '        if (refused) end = failure()\n', '', 'a second refusal does not end the turn'],
  ['src/assistant.ts', "      if (unproposed || (error && error.code !== 'REPEATED_CALL')) return finish(...failure())\n", '', 'the model describes a failure in its own words'],
  ['src/assistant.ts', "if (unproposed || (error && error.code !== 'REPEATED_CALL'))", "if (error && error.code !== 'REPEATED_CALL')", 'the model describes a refused change as made'],
  ['src/assistant.ts', "return finish('answer', unmask(clean(output)))", "return finish('answer', clean(output))", 'order references are left in answers'],
  ['src/assistant.ts', '      .onConflictDoNothing()\n      .returning({ turn: turns.turn })', '      .returning({ turn: turns.turn })', 'a simultaneous turn is not reported as busy'],
  ['src/model.ts', "tool_choice: mustCall ? 'required' : 'auto',", "tool_choice: 'auto', temperature: 0,", 'the request to the model changes'],
  ['src/model.ts', '        signal: AbortSignal.timeout(120_000),\n', '', 'a model call has no time limit'],
  // What the model may read and propose
  ['src/assistant.ts', "if (hidden.has(key)) return [[key, field ? '(not shown to the assistant)' : '']]", 'if (hidden.has(key)) return [[key, field]]', 'stored text reaches the model'],
  ['src/assistant.ts', 'const { asked: patch, ...remarks } = requested(patchFrom(changes, current), current, said)', 'const { asked: patch, ...remarks } = { asked: patchFrom(changes, current), omitted: [] }', 'settings are proposed without evidence'],
  ['src/assistant.ts', '.${left}${also}', '.${also}', 'a dropped setting goes unmentioned'],
  ['src/assistant.ts', "const time = side === 'Open' && value === '24:00' ? '00:00' : value", 'const time = value', 'an opening time of 24:00 is refused as invalid'],
  ['src/assistant.ts', '      checkAction(args.action, id, said)\n', '', 'order actions are proposed without evidence'],
  ['src/assistant.ts', '      if (!identified.has(id))', '      if (false)', 'an order nobody identified is acted on'],
  ['src/assistant.ts', 'if (page.orders.length === 1 && (!status || said.text.includes(status)))', 'if (page.orders.length === 1)', 'a filter the model chose identifies an order'],
  ['src/assistant.ts', '      const basket = items.filter(({ item }) =>\n        written.includes(item.trim().toLowerCase().replace(/s$/, \'\')),\n      )', '      const basket = items', 'invented basket items are diagnosed'],
  ['src/assistant.ts', "const written = said.message + ' ' + said.text", 'const written = said.text', 'a basket item next to “keep” is dropped'],
  ['src/assistant.ts', 'mode: mode && mentions(mode, said) ? mode : undefined,', 'mode,', 'an unasked service filter is kept'],
  ['src/grounding.ts', "  if (deferred.test(message) || conditional.test(unruled.join(' '))) refuse(later)\n", '', 'a request for later is proposed now'],
  ['src/grounding.ts', '  if (patch && !weekly && dated.test(message)) refuse(later)\n', '', 'a change set for a weekday is proposed now'],
  ['src/grounding.ts', "const weekly = patch && 'hours' in patch && (Object.keys(patch).length === 1 || opening.test(e.text))", "const weekly = patch && 'hours' in patch", 'an hours entry the model added hides a date'],
  ['src/grounding.ts', '  if (patch && period.test(message)) refuse(temporary)\n', '', 'a change for one evening is proposed as a standing one'],
  ['src/grounding.ts', 'if (patch && period.test(message))', 'if (patch && period.test(e.text))', 'a question about tonight blocks the change after it'],
  ['src/grounding.ts', '.filter((sentence) => !(rules && automated([sentence])))', '', 'an automatic rule worded with its condition is refused'],
  ['src/grounding.ts', '!(rules && automated([sentence]))', '!automated([sentence])', 'a condition passes when it mentions an automatic rule'],
  ['src/grounding.ts', '  if (question.test(e.message.trim())) refuse(asking)\n', '', 'a question is proposed as a change'],
  ['src/grounding.ts', '      continue\n    }\n    if (!(key in patch)) {', '    }\n    if (!(key in patch)) {', 'settings nobody asked for are kept'],
  ['src/grounding.ts', 'for (const key of Object.keys(proposed) as (keyof Patch)[]) {', 'for (const key of Object.keys(patch) as (keyof Patch)[]) {', 'a value that already holds is no longer reported as unchanged'],
  ['src/grounding.ts', '`${label[key]} is already ${show(key, current[key])}`', '`${label[key]} already has this value`', 'an unchanged value is reported without saying what holds'],
  ['src/grounding.ts', 'if (key in patch && !kept && !(mode && any(mode)(e.kept))) omitted.push(label[key])', 'if (!kept && !(mode && any(mode)(e.kept))) omitted.push(label[key])', 'a value that already holds is reported as left out'],
  ['src/grounding.ts', '!kept && !(mode && any(mode)(e.kept))) omitted.push(label[key])', '!kept) omitted.push(label[key])', 'a setting the operator asked to keep is reported as left out'],
  ['src/grounding.ts', "const kept = key !== 'hours' && (last ? e.kept.includes(last) : names[key](e.kept))", "const kept = key !== 'hours' && names[key](e.kept)", 'a remark with “keep” blocks the request after it'],
  ['src/grounding.ts', "const kept = key !== 'hours' && (last", 'const kept = (last', 'keeping one weekday blocks the change to the others'],
  ['src/grounding.ts', ' || kept.has(i)) return now', ') return now', 'a weekday the operator asked to keep is changed'],
  ['src/grounding.ts', 'if (!weekdaysIn(request).size && !everyDay.test(request))', 'if (false)', 'a closing time with no days lets the model choose the schedule'],
  ['src/grounding.ts', 'byDay.get(i) ?? given', 'given', 'a weekday can take a time written for a different day'],
  ['src/grounding.ts', 'endsWithDay.test(last)', 'false', 'a shared time is lost when one day also has its own closing time'],
  ['src/grounding.ts', "text.replace(/\\b7(?= days\\b)/g, 'seven').matchAll(clock)", 'text.matchAll(clock)', 'the number of days is accepted as a clock time'],
  ['src/grounding.ts', '.filter((d) => !excepted.has(d))', '', 'a weekday after “except” is changed'],
  ['src/grounding.ts', 'but(?! ${weekday})', 'but', 'a weekday after “every day but” is changed'],
  ['src/grounding.ts', "weekdaysIn(times(rest).length ? '' : rest)", 'weekdaysIn(rest)', 'a weekday given its own time is read as an exception'],
  ['src/grounding.ts', "const [rest, ...others] = sentences(after.join(' '))", "const [rest, ...others] = [after.join(' ')]", 'an exception reaches into the next sentence'],
  ['src/grounding.ts', 'all.length && dayList.test(part)', 'false', 'a list of weekdays is cut at “and”'],
  ['src/grounding.ts', 'as (?:it is|they are|is)', 'as (?:it is|is)', '“as they are” is not read as keeping'],
  ['src/grounding.ts', '`for (?:${count}|', '`for (?:(?:${count})?|', 'weekly hours “for weekends” are refused as a period'],
  ['src/grounding.ts', " && !/\\b(?:early|earlier|late|later)\\b/.test(part)", '', '“close early” closes the day'],
  ['src/grounding.ts', "    if (than?.endsWith('off')) zero = nothing.test(plain)\n", '', '“50 cents off” is read as free'],
  ['src/grounding.ts', "    if (than?.endsWith('off')) zero = nothing.test(plain)\n    if (/^(?:%|percent)/.test(unit)) continue\n", "    if (/^(?:%|percent)/.test(unit)) continue\n    if (than?.endsWith('off')) zero = nothing.test(plain)\n", '“10% off” is read as free'],
  ['src/grounding.ts', 'several && part.includes(order)', 'false', 'an order takes the action written for another'],
  ['src/grounding.ts', 'several && part.includes(order)', 'part.includes(order)', 'a remark about an order hides the request after it'],
  ['src/grounding.ts', ', e.own].find((parts) =>', '].find((parts) =>', 'an action asked for earlier outlives a new request'],
  ['src/grounding.ts', 'delivery.test(part) && cost.test(part) && !minimum.test(part)', 'delivery.test(part) && cost.test(part)', 'a minimum is read as the delivery fee'],
  ['src/grounding.ts', '(about.length > 0 && !served && any(word)(texts))', 'any(word)(texts)', 'a minimum takes its service from another sentence'],
  ['src/grounding.ts', '(?:(?!pick|deliver|collect)\\w+ )?orders', '(?:\\w+ )?orders', 'stopping delivery orders pauses all ordering'],
  ['src/grounding.ts', 'read.find((found) => found.targets.length + found.differences.length) ?? read[2]', 'read[2]', 'an amount is read for another setting'],
  ['src/grounding.ts', "if (!text && key === 'autoAccept' && value) return", 'if (!text && value) return', 'a switch turns on without a word for it'],
  ['src/grounding.ts', '    if (invented && !others.length && changed.length === 2 && oneTime && now)', '    if (invented && now)', 'a closing time nobody gave is replaced silently'],
  ['src/grounding.ts', '(part) => !times(part).length && !/', '(part) => !/', 'a closing time closes the whole day'],
  ['src/grounding.ts', 'days(part)?.has(i) ?? untimed', 'days(part)?.has(i) ?? true', 'a remark about closing closes a day that has a closing time'],
  // Conversation memory
  ['src/assistant.ts', '.where(and(eq(turns.restaurantId, c.restaurantId), eq(turns.conversationId, conversationId)))', '.where(eq(turns.conversationId, conversationId))', 'a conversation is readable across restaurants'],
  ['src/assistant.ts', '.limit(memoryTurns)', '.limit(60)', 'the memory turn limit is gone'],
  ['src/assistant.ts', 'while (history.length && JSON.stringify(history).length > memoryChars) history.shift()', '', 'the memory size limit is gone'],
  ['src/grounding.ts', ': e.own.filter((part) => !named([part]))', ': e.own', 'a follow-up takes its value from a clause about another setting'],
  ['src/assistant.ts', 'const open = waiting || !topical(evidence(input.message)) ? last : undefined', 'const open = last', 'a settled request completes a new one'],
  ['src/assistant.ts', 'waiting || !topical(evidence(input.message))', '!topical(evidence(input.message))', 'an undecided request does not complete the message after it'],
  ['src/assistant.ts', 'waiting || !topical(evidence(input.message))', 'waiting', 'a correction cannot refer to the request before it'],
  ['src/assistant.ts', "const waiting = last?.outcome === 'clarification' || previous", 'const waiting = previous', 'an answer is read without the question it answers'],
  ['src/assistant.ts', "const accepted = /\\?$/.test(question) && !/\\bor\\b/.test(question) && yes.test(input.message)", 'const accepted = false', 'an offer the operator accepted is forgotten'],
  ['src/assistant.ts', ' && yes.test(input.message)', '', 'any reply accepts what the assistant offered'],
  ['src/assistant.ts', "(?!.*(?:\\b(?:no|not|never|but)\\b|n['’]t\\b))", '', 'a yes with a reservation accepts the offer'],
  ['src/assistant.ts', ' && !/\\bor\\b/.test(question)', '', 'a yes picks one of two alternatives'],
  ['src/assistant.ts', '/\\?$/.test(question) && ', '', 'a yes accepts a statement'],
  ['src/assistant.ts', 'sentences(open.message.trim()).at(-1)!', 'open.message.trim().toLowerCase()', 'a yes accepts everything the assistant said'],
  ['src/assistant.ts', 'state: state && proposalState({ state, expiresAt: expiresAt! }, c.clock),', "state: state && ('pending' as const),", 'a decided proposal is replayed as pending'],
  ['src/assistant.ts', 'const proposal = state && { proposal: past.message, state }', 'const proposal = state && { state }', 'a past proposal is replayed without the change it proposed'],
  // The order a follow-up means
  ['src/assistant.ts', "  if (outcome !== 'answer' && outcome !== 'proposal') return []\n", '', 'a refused request identifies its order for the next turn'],
  ['src/assistant.ts', "    .filter((step) => !misuse.has(step.error?.code ?? ''))\n", '', 'a reference the model got wrong counts as an order'],
  ['src/assistant.ts', 'return matches.length === 1 ? [matches[0].id] : []', 'return []', 'the single match of a listing is forgotten'],
  ['src/assistant.ts', '[...earlier.flatMap(orderIds), ...shown(last)]', '[...orderIds(last.input), ...shown(last)]', 'the order in an accepted question is forgotten'],
  ['src/assistant.ts', 'named.length ? named : before.size === 1 ? before : []', 'named.length ? named : before', 'one of two orders is picked for “it”'],
  ['src/assistant.ts', 'named.length ? named : before.size === 1 ? before : []', '[...named, ...before]', 'an earlier order is acted on although the message names another'],
  // Settings mentioned outside the proposed change
  ['src/assistant.ts', '.${left}${also}', '.${left}', 'a setting missing from the model call goes unmentioned'],
  ['src/grounding.ts', 'const unambiguous = e.own.filter', 'const unambiguous = e.parts.filter', 'a past request earns a remark in the current turn'],
  ['src/grounding.ts', 'keys.filter((key) => names[key]([part])).length === 1', 'true', 'a clause naming two switches earns an ambiguous remark'],
  ['src/grounding.ts', 'if (key in proposed || names[key](e.kept)) continue', 'if (key in proposed) continue', 'a request to keep a setting earns a remark'],
  ['src/grounding.ts', 'return targets.length + differences.length === 1', 'return true', 'an amount is flagged without a single value'],
  ['src/grounding.ts', "if (typeof current[key] === 'boolean') return on.test(part) || off.test(part)", "if (typeof current[key] === 'boolean') return true", 'a switch is flagged without a direction'],
  ['src/grounding.ts', "if (key === 'hours') return times(part).length || weekdaysIn(part).size", "if (key === 'hours') return false", 'a separate opening time goes unmentioned'],
  // Concurrent writers must lock the row before reading the state they act on.
  ['src/service.ts', ".from(settings).where(scope).for('update')", '.from(settings).where(scope)', 'settings edits read the version without locking'],
  ['src/service.ts', ".from(orders).where(scope).for('update')", '.from(orders).where(scope)', 'order actions read the version without locking'],
  ['src/service.ts', ".from(proposals).where(scope).for('update')", '.from(proposals).where(scope)', 'decisions read a pending proposal without locking'],
  ['src/service.ts', "      .for('update')\n    if (!q)", '    if (!q)', 'submissions read the quote without locking'],
  // Provider format, replay and reply handling
  ['src/model.ts', "env.MODEL_API ?? 'chat-completions'", "env.MODEL_API ?? 'responses'", 'an unset format changes the default model protocol'],
  ['src/model.ts', "if (api !== 'chat-completions' && api !== 'responses')", 'if (false)', 'an unknown format reaches the provider'],
  ['src/model.ts', "path: '/responses',", "path: '/chat/completions',", 'Responses uses the wrong endpoint'],
  ['src/model.ts', 'if (message.content !== null) input.push', "if (message.role !== 'system' && message.content !== null) input.push", 'Responses loses the system instructions'],
  ['src/model.ts', 'role: message.role, content: message.content', "role: 'user', content: message.content", 'assistant text is replayed as user input'],
  ['src/model.ts', 'call_id: call.id, ...call.function', 'id: call.id, ...call.function', 'a replayed call uses a provider item ID'],
  ['src/model.ts', 'call_id: message.tool_call_id,', "call_id: 'unrelated',", 'tool output loses its matching call ID'],
  ['src/model.ts', 'output: message.content,', "output: '',", 'a tool result is discarded during replay'],
  ['src/model.ts', 'tools: tools.map((tool) => ({ type: tool.type, ...tool.function }))', 'tools', 'Responses tool definitions stay nested'],
  ['src/model.ts', 'store: false,', 'store: true,', 'the provider is asked to store conversation state'],
  ['src/model.ts', "output.find((entry) => entry.type === 'function_call')", "output.findLast((entry) => entry.type === 'function_call')", 'a later call replaces the first Responses call'],
  ['src/model.ts', 'if (call) return { call: functionCall.parse(call) }', "if (call && !output.some((entry) => entry.type === 'message')) return { call: functionCall.parse(call) }", 'text wins over an explicit function call'],
  ['src/model.ts', "if (part.type === 'output_text')", 'if (true)', 'non-text parts are treated as output text'],
  ['src/model.ts', "content: parts.join('')", 'content: parts[0]', 'only the first output text part survives'],
  ['src/model.ts', 'args: call.arguments }', 'args: {} }', 'invalid JSON arguments silently become an empty object'],
  ['src/model.ts', 'if (tools.some((tool) => tool.function.name === name))', 'if (false)', 'text tool calls are never recovered'],
  ['src/model.ts', "throw failed('returned an unreadable response')", "throw failed('returned neither a tool call nor text')", 'malformed replies are mistaken for empty replies'],
  ['src/model.ts', "throw failed(timedOut ? 'did not answer within two minutes' : 'could not be reached')", "throw failed('could not be reached')", 'a timeout is reported as a connection failure'],
  ['src/model.ts', "if (!response.ok) throw failed('request failed with HTTP ' + response.status)", "if (!response.ok) throw failed('could not be reached')", 'the upstream HTTP status is lost'],
  ['src/model.ts', "const text = content?.replace(/<think>[\\s\\S]*?<\\/think>/g, '').trim()", 'const text = content?.trim()', 'internal thinking appears in an answer'],
  ['scripts/database.ts', 'model: { MODEL_NAME, MODEL_URL, MODEL_KEY, MODEL_API }', 'model: { MODEL_NAME, MODEL_URL, MODEL_KEY }', 'the evaluator drops the selected model format'],
]

const stale = mutants.filter(([file, from]) => readFileSync(file, 'utf8').split(from).length !== 2)
if (stale.length) {
  for (const [file, from] of stale) console.error(`${file} no longer contains exactly once: ${from}`)
  process.exit(1)
}
const copy = mkdtempSync(join(tmpdir(), 'mutants-'))
const chosen = process.argv.slice(2).map(Number)
function testsPass() {
  const command = ['exec', 'vitest', 'run', '--dir', 'tests', '--bail', '1']
  // A run that stops at its first failure skips its cleanup, so its temporary files go into the copy.
  const env = { ...process.env, TMPDIR: join(copy, 'tmp') }
  const { status } = spawnSync('pnpm', command, { cwd: copy, stdio: 'ignore', env })
  if (status === null) throw new Error('The test run did not finish.')
  return status === 0
}
let survived = 0
try {
  for (const path of ['src', 'scripts', 'tests', 'drizzle', 'web/src', 'package.json', '.dev.vars'])
    if (existsSync(path)) cpSync(path, join(copy, path), { recursive: true })
  symlinkSync(resolve('node_modules'), join(copy, 'node_modules'))
  mkdirSync(join(copy, 'tmp'))
  // A failing run counts as a caught defect only if the same run passes without one.
  if (!testsPass()) throw new Error('The tests fail without a seeded defect. Run pnpm test first.')
  mutants.forEach(([file, from, to, defect], index) => {
    if (chosen.length && !chosen.includes(index + 1)) return
    const source = readFileSync(file, 'utf8')
    writeFileSync(
      join(copy, file),
      source.replace(from, () => to),
    )
    const unnoticed = testsPass()
    writeFileSync(join(copy, file), source)
    if (unnoticed) survived++
    console.log(`${String(index + 1).padStart(2)} ${unnoticed ? 'SURVIVED' : 'caught  '} ${defect}`)
  })
} finally {
  rmSync(copy, { recursive: true, force: true })
}
console.log(
  survived ? `${survived} seeded defects went unnoticed.` : 'The tests caught every seeded defect.',
)
process.exitCode = survived ? 1 : 0
