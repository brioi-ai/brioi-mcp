import { setTimeout as sleep } from 'node:timers/promises'
import { checkWalletGuardrail, quoteForRequest } from './estimator.mjs'
import { getSyncImageTimeoutMs, parseTaskId, queryMediaTask, finalizeVideoTask, submitAndPollImage, sanitizeErrorText } from './brioi-client.mjs'

export function result(payload, isError = false) {
  return { isError, content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload }
}

export function enforceBudget(spec, params, estimate) {
  const guard = checkWalletGuardrail({ spec, params, estimate })
  if (guard.blocked) throw new Error(guard.reason)
}

export async function finalizeDraft(params, pricing, opts) {
  const { prefix, rawId } = parseTaskId(params.finalize_task_id, 'video')
  if (prefix !== 'vid') throw new Error('Expected a Kling video draft task ID')
  const task = await queryMediaTask('vid:' + rawId, opts)
  const draft = task.draft
  if (task.status !== 'completed' || draft?.finalizable !== true ||
      !(Number(draft.finalize_before) > Date.now() / 1000) ||
      (task.model && task.model !== 'kling-4.5-preview')) {
    throw new Error('A completed, unexpired Kling | Official 480p draft with finalizable=true is required.')
  }
  const model = pricing?.models?.find(m => m.id === 'kling-4.5-preview')
  const official = model?.officialRates
  if (!(task.duration > 0 && task.duration <= 45) || official?.group !== 'Kling | Official' ||
      !(official.perSecondCny?.['1080p'] > 0) || pricing.stale) {
    throw new Error('Cannot verify draft duration or current Kling | Official rate. No finalize request submitted.')
  }
  const spec = { kind: 'video', id: model.id }
  const effective = { ...params, duration: task.duration, resolution: '1080p' }
  const estimate = quoteForRequest(pricing, { ...model, ...official }, spec, effective)
  if (!(estimate?.estimatedUsd > 0)) throw new Error('Finalize price unavailable')
  const quote = { action: 'finalize_1080p', group: official.group, duration: task.duration, estimate, separatelyBilled: true }
  if (params.dry_run) return result({ ...quote, dryRun: true, charged: false })
  enforceBudget(spec, effective, estimate)
  if (!params.confirm_high_cost) throw new Error('Finalizing is separately billed and single-use. Preview with dry_run, then confirm_high_cost after user approval.')
  opts.signal?.throwIfAborted()
  const fin = await finalizeVideoTask(params.finalize_task_id, opts)
  return result({ ...quote, ...fin, status: 'submitted', nextStep: 'Poll this new task ID with get_task.' })
}

// Keep one receipt per requested slot. A network error on POST does not prove rejection.
export async function imageBatch(spec, params, opts) {
  if (spec.protocol === 'gemini_sync') {
    const syncTimeoutMs = opts.syncTimeoutMs ?? getSyncImageTimeoutMs()
    const count = Math.max(1, Number(params.count || 1))
    if (opts.signal?.aborted) {
      return { slots: [], items: [], unsubmitted: Array.from({ length: count }, (_, i) => i + 1) }
    }
    // Run sync image slots concurrently with independent per-slot timeouts (never share one deadline across multiple images).
    const settled = await Promise.all(Array.from({ length: count }, async (_, i) => {
      const index = i + 1
      if (opts.signal?.aborted) return { index, unsubmitted: true }
      try {
        const response = await submitAndPollImage(spec, params, {
          ...opts,
          syncTimeoutMs,
          signal: opts.signal,
          pollTimeoutMs: 0,
        })
        return { index, response }
      } catch (err) {
        return { index, error: sanitizeErrorText(err.message) }
      }
    }))
    const slots = []
    const items = []
    const unsubmitted = []
    for (const entry of settled) {
      if (entry.unsubmitted) {
        unsubmitted.push(entry.index)
        continue
      }
      if (entry.error) {
        slots.push({ index: entry.index, status: 'unknown', error: entry.error })
        continue
      }
      const { status, taskId, error } = entry.response
      const outItems = Array.isArray(entry.response.items) ? entry.response.items : []
      slots.push({
        index: entry.index,
        status,
        taskId,
        error,
        outputIndexes: outItems.map((_, j) => items.length + j + 1),
      })
      items.push(...outItems)
    }
    return { slots, items, unsubmitted }
  }

  const slots = []
  const items = []
  const deadline = Date.now() + 40_000
  for (let index = 1; index <= params.count; index++) {
    if (opts.signal?.aborted || Date.now() >= deadline) break
    try {
      const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()))
      const response = await submitAndPollImage(spec, params, {
        ...opts,
        signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
        pollTimeoutMs: params.count === 1 ? 0 : Math.min(opts.pollIntervalMs, deadline - Date.now()),
      })
      const { status, taskId, error } = response
      slots.push({ index, status, taskId, error, outputIndexes: response.items.map((_, i) => items.length + i + 1) })
      items.push(...response.items)
      if (status !== 'completed' && status !== 'pending') break
    } catch (err) {
      slots.push({ index, status: 'unknown', error: sanitizeErrorText(err.message) })
      break
    }
  }
  const unsubmitted = Array.from({ length: params.count - slots.length }, (_, i) => slots.length + i + 1)
  return { slots, items, unsubmitted }
}

export async function waitForTask(taskId, waitSec, interval, opts) {
  const { prefix } = parseTaskId(taskId)
  if (prefix === 'mcp_sync') {
    if (!opts?.syncJobs) {
      throw new Error('Hosted sync task IDs (mcp_sync:...) can only be retrieved from the remote MCP server https://mcp.brioi.com/mcp.')
    }
    const startedMs = Date.now()
    const job = await opts.syncJobs.waitForJob(taskId, opts.apiKey, waitSec, opts.signal)
    if (job.status === 'delegated' && job.delegatedTaskId && !job.delegatedTaskId.startsWith('mcp_sync:')) {
      const elapsedSec = (Date.now() - startedMs) / 1000
      const remainingSec = Math.max(0, Math.min(45, Number(waitSec) || 0) - elapsedSec)
      return waitForTask(job.delegatedTaskId, remainingSec, interval, opts)
    }
    return job
  }
  if (prefix === 'mj') interval = Math.max(interval, 5000)
  const deadline = Date.now() + Math.min(45, waitSec) * 1000
  let current = await queryMediaTask(taskId, opts)
  while (current.status === 'pending' && Date.now() < deadline) {
    await sleep(Math.min(interval, deadline - Date.now()), undefined, { signal: opts.signal })
    if (Date.now() >= deadline) break
    const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()))
    try {
      current = await queryMediaTask(taskId, { ...opts, signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout })
    } catch (err) {
      if (timeout.aborted && !opts.signal?.aborted) break
      throw err
    }
  }
  return current
}
