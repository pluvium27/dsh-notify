/**
 * Thin freedesktop notification transport over `notify-send`.
 *
 * One process per notification is cheap enough for the handful of attention
 * points a turn produces, and it keeps a broken notification server from
 * touching the Harness: every failure resolves to `undefined`.
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/**
 * Notification artwork. The row icon stays 36×36 for the plugin list; this
 * variant carries a 128×128 intrinsic size so the server does not have to
 * upscale a 36 px raster.
 */
export const DEFAULT_ICON = fileURLToPath(new URL('../icon-notify.svg', import.meta.url))

/** Server-assigned notification ids, per coalescing key, for `--replace-id`. */
const replaceIds = new Map()

/** Per-key delivery chains, so back-to-back notifications see the previous id. */
const queues = new Map()

/** Set once `notify-send` is proven absent, so a headless box logs one line, not one per event. */
let unavailable = false

/** Set once an action notification fails, so later ones skip the unsupported flag. */
let actionsUnsupported = false

/** Live notification subprocesses, killed when the plugin unloads. */
const children = new Set()

/** Stop tracking a child once it settles. */
function track(child) {
  children.add(child)
  const drop = () => { children.delete(child) }
  child.once('close', drop)
  child.once('error', drop)
  return child
}

/** Kill every notification subprocess this module started. */
export function shutdown() {
  for (const child of children) {
    try { child.kill() } catch { /* already gone */ }
  }
  children.clear()
}

/**
 * Run one child process and collect its output.
 * @param {string} command - executable name resolved on PATH.
 * @param {readonly string[]} args - argv.
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = track(spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }))
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => { resolve({ code, stdout, stderr }) })
  })
}

/**
 * Build argv, spawn `notify-send`, and remember the assigned id.
 * @param {object} input - notification fields, as accepted by {@link notify}.
 * @returns {Promise<number | undefined>} the server-assigned id, when reported.
 */
async function deliver(input) {
  if (unavailable) return undefined
  const args = [
    '-a', input.appName || 'DeepSeek Harness',
    '-i', input.icon || DEFAULT_ICON,
    '-u', input.urgency || 'normal',
    '-t', String(input.timeout ?? 8000),
    '-c', input.category || 'x-dsh.notify',
    '-p',
  ]
  const previous = input.key ? replaceIds.get(input.key) : undefined
  if (previous !== undefined) args.push('-r', String(previous))
  args.push(input.summary)
  if (input.body) args.push(input.body)

  try {
    const result = await run('notify-send', args)
    if (result.code !== 0) {
      const detail = result.stderr.trim()
      console.warn(`[dsh-notify] notify-send exited ${result.code}${detail ? `: ${detail}` : ''}`)
      return undefined
    }
    const id = Number.parseInt(result.stdout.trim(), 10)
    if (!Number.isFinite(id)) return undefined
    if (input.key) replaceIds.set(input.key, id)
    return id
  } catch (error) {
    if (error?.code === 'ENOENT') {
      unavailable = true
      console.warn('[dsh-notify] notify-send not found on PATH; desktop notifications stay off')
    } else {
      console.warn(`[dsh-notify] notify-send failed: ${error?.message ?? error}`)
    }
    return undefined
  }
}

/**
 * Show one notification, replacing the previous one for the same key.
 *
 * Deliveries with one key run one after another, so a burst of approvals
 * replaces the same server notification instead of stacking new ones.
 * @param {object} input - notification fields.
 * @param {string} [input.key] - coalescing key, such as `approval:session-1`.
 * @param {string} input.summary - notification title.
 * @param {string} [input.body] - notification body.
 * @param {'low' | 'normal' | 'critical'} [input.urgency] - freedesktop urgency.
 * @param {number} [input.timeout] - expiry in ms; 0 asks the server to keep it.
 * @param {string} [input.category] - freedesktop category.
 * @param {string} [input.appName] - application name shown by the server.
 * @param {string} [input.icon] - icon path or stock icon name.
 * @returns {Promise<number | undefined>} the server-assigned id, when reported.
 */
export function notify(input) {
  const key = input?.key
  if (!key) return deliver(input)
  const previous = queues.get(key) ?? Promise.resolve()
  const task = previous.then(() => deliver(input), () => deliver(input))
  queues.set(key, task.then(() => {}, () => {}))
  return task
}

/**
 * Show one notification with an action button and keep it open until the user
 * picks a button or dismisses it. The id usually arrives long before the
 * action, so both are separate promises.
 *
 * `notify-send -A` implies `--wait`, which is why this path owns a child
 * process per notification instead of reusing {@link notify}.
 * @param {object} input - the same fields as {@link notify}, plus `actions`.
 * @param {Array<{ name: string, label: string }>} input.actions - buttons to show, in order.
 * @returns {{ id: Promise<number | undefined>, action: Promise<string | undefined> }}
 */
export function notifyWithAction(input) {
  if (actionsUnsupported) {
    return { id: notify(input), action: Promise.resolve(undefined) }
  }
  const id = Promise.withResolvers()
  const action = Promise.withResolvers()
  const key = input?.key
  const start = () => {
    if (unavailable) {
      id.resolve(undefined)
      action.resolve(undefined)
      return undefined
    }
    const args = [
      '-a', input.appName || 'DeepSeek Harness',
      '-i', input.icon || DEFAULT_ICON,
      '-u', input.urgency || 'normal',
      '-t', String(input.timeout ?? 0),
      '-c', input.category || 'x-dsh.notify',
    ]
    for (const action of Array.isArray(input.actions) ? input.actions : []) {
      if (!action?.name || !action.label) continue
      args.push('-A', `${action.name}=${action.label}`)
    }
    args.push('-p', '-w')
    const previous = key ? replaceIds.get(key) : undefined
    if (previous !== undefined) args.push('-r', String(previous))
    args.push(input.summary)
    if (input.body) args.push(input.body)

    let settledId = false
    let settledAction = false
    const child = track(spawn('notify-send', args, { stdio: ['ignore', 'pipe', 'pipe'] }))
    let buffer = ''
    child.stdout?.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        if (!settledId) {
          const value = Number.parseInt(line, 10)
          if (Number.isFinite(value)) {
            settledId = true
            if (key) replaceIds.set(key, value)
            id.resolve(value)
            continue
          }
        }
        if (!settledAction) {
          settledAction = true
          action.resolve(line)
        }
      }
    })
    child.stderr?.on('data', () => {})
    child.on('error', (error) => {
      if (error?.code === 'ENOENT') unavailable = true
      if (!settledId) { settledId = true; id.resolve(undefined) }
      if (!settledAction) { settledAction = true; action.resolve(undefined) }
    })
    child.on('close', (code) => {
      if (!settledId) {
        settledId = true
        if (code === 0) {
          id.resolve(undefined)
        } else {
          // An old libnotify rejects `-A`: fall back to a plain notification
          // so the event is not silently lost.
          actionsUnsupported = true
          void deliver(input).then((value) => { id.resolve(value) }, () => { id.resolve(undefined) })
        }
      }
      if (!settledAction) { settledAction = true; action.resolve(undefined) }
    })
    return undefined
  }

  if (!key) start()
  else {
    const previous = queues.get(key) ?? Promise.resolve()
    const chain = previous.then(start, start).then(() => id.promise).then(() => {}, () => {})
    queues.set(key, chain)
  }
  return { id: id.promise, action: action.promise }
}

/**
 * Ask the notification server to close one of our notifications.
 * @param {number | undefined} id - id previously returned by {@link notify}.
 * @param {string} [key] - the coalescing key whose mapping should be dropped.
 * @returns {Promise<boolean>} whether the call succeeded; failures are not errors here.
 */
export async function closeNotification(id, key) {
  if (key !== undefined && replaceIds.get(key) === id) replaceIds.delete(key)
  if (!Number.isFinite(id) || unavailable) return false
  try {
    const result = await run('gdbus', [
      'call', '--session',
      '--dest', 'org.freedesktop.Notifications',
      '--object-path', '/org/freedesktop/Notifications',
      '--method', 'org.freedesktop.Notifications.CloseNotification',
      String(id),
    ])
    return result.code === 0
  } catch {
    return false
  }
}

/**
 * Drop the remembered id and delivery chain for one key.
 * Called when a session is disposed so long-lived processes do not accumulate keys.
 * @param {string} key - coalescing key to forget.
 */
export function forget(key) {
  if (!key) return
  replaceIds.delete(key)
  queues.delete(key)
}
