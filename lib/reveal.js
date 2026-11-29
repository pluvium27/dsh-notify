/**
 * Host → page channel for "show me this session".
 *
 * The Desktop app's `dsh://open` focuses the window but cannot name a
 * session, and Linux never forwards a deep link into a running instance.
 * The page already holds the session UI, so the Host streams the request to
 * every connected page, which switches with `uiWorkspace.openSession()`.
 */

/** Same-origin route the browser half subscribes to. */
export const REVEAL_PATH = '/dsh-notify/reveal'

/** How long a reveal stays valid for a page that loads right after the click. */
const REPLAY_WINDOW_MS = 30_000
const HEARTBEAT_MS = 25_000

/**
 * Register the streaming route and return its broadcaster.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context with `webServer`.
 * @returns {{ broadcast: (sessionId: string) => void }}
 */
export function installRevealRoute(ctx) {
  const clients = new Set()
  /** Last reveal, replayed once to a page that connects just after the click. */
  let last

  const frame = (sessionId) => `data: ${JSON.stringify({ sessionId })}\n\n`
  const write = (response, text) => {
    try {
      response.write(text)
    } catch {
      clients.delete(response)
    }
  }

  const broadcast = (sessionId) => {
    last = { sessionId, at: Date.now() }
    for (const response of clients) write(response, frame(sessionId))
  }

  ctx.effect(() => {
    const heartbeat = setInterval(() => {
      for (const response of clients) write(response, ': ping\n\n')
    }, HEARTBEAT_MS)
    heartbeat.unref?.()
    const off = ctx.webServer.register({
      kind: 'exact',
      path: REVEAL_PATH,
      handler(request, response) {
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        response.write(': connected\n\n')
        clients.add(response)
        const drop = () => { clients.delete(response) }
        response.on('close', drop)
        response.on('error', drop)
        request.on('close', drop)
        if (last !== undefined && Date.now() - last.at < REPLAY_WINDOW_MS) {
          write(response, frame(last.sessionId))
        }
      },
    })
    return () => {
      clearInterval(heartbeat)
      off()
      for (const response of clients) {
        try { response.end() } catch { /* already closed */ }
      }
      clients.clear()
    }
  }, 'dsh-notify: reveal stream')

  return { broadcast }
}
