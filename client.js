/* dsh-notify — browser half: decorate the tab title with the session state. */
window.__ModuleLoader__.load({
  id: 'dsh-notify',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** State prefixes, in priority order; the first match wins. */
    const PREFIX = {
      pending: '🔔 ',
      running: '⏳ ',
      failed: '❗ ',
      done: '✅ ',
    }
    const PREFIXES = Object.values(PREFIX)

    let desired = ''
    let installed = false
    let titleElement
    let observer

    /** Strip any prefix this plugin may have added, so re-decoration is idempotent. */
    function plain(title) {
      for (const prefix of PREFIXES) {
        if (title.startsWith(prefix)) return title.slice(prefix.length)
      }
      return title
    }

    /** Write the decorated title only when it differs. */
    function paint() {
      if (!installed || typeof document === 'undefined') return
      const current = document.title
      const next = desired ? `${desired}${plain(current)}` : plain(current)
      if (current !== next) document.title = next
    }

    /** Map the session facts to one prefix; the first truthy state wins. */
    function prefixFor(state) {
      if (state.pending) return PREFIX.pending
      if (state.running) return PREFIX.running
      if (state.failed) return PREFIX.failed
      if (state.done) return PREFIX.done
      return ''
    }

    function setState(state) {
      const next = prefixFor(state)
      if (next === desired) return
      desired = next
      paint()
    }

    /** Reads the active Session's status through the standard slot props. */
    function TitleState(props) {
      const useSessions = props.useSessions
      const useSessionStatus = props.useSessionStatus
      const usePanelInfo = props.usePanelInfo

      const activeId = useSessions((state) => {
        for (const row of Object.values(state.byId)) {
          if ((row.retainedBy?.mainView ?? 0) > 0) return row.id
        }
        return undefined
      })
      const pending = useSessionStatus((table) => table.get(activeId)?.pendingInteraction !== undefined)
      const running = useSessionStatus((table) => table.get(activeId)?.running === true)
      const completion = useSessionStatus((table) => {
        const status = table.get(activeId)
        if (!status?.completionUnread) return 0
        return status.completionFailed ? 2 : 1
      })
      const conversation = usePanelInfo((info) => info.activePanelId === null)

      React.useEffect(() => {
        setState({
          pending: conversation && pending,
          running: conversation && running,
          done: conversation && completion === 1,
          failed: conversation && completion === 2,
        })
      })
      return null
    }

    /** Guard the hook-dependent body: without the standard props, render nothing. */
    function Title(props) {
      if (typeof props?.useSessions !== 'function'
        || typeof props?.useSessionStatus !== 'function'
        || typeof props?.usePanelInfo !== 'function') return null
      return h(TitleState, props)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          if (typeof document === 'undefined') return
          installed = true
          titleElement = document.querySelector('title')
          if (titleElement && typeof MutationObserver === 'function') {
            // The host's own DocumentTitle rewrites document.title on session
            // switches and title updates; re-apply our prefix after each write.
            observer = new MutationObserver(() => { paint() })
            observer.observe(titleElement, { childList: true, characterData: true, subtree: true })
          }
          return () => {
            installed = false
            desired = ''
            observer?.disconnect()
            observer = undefined
            titleElement = undefined
            if (typeof document !== 'undefined') document.title = plain(document.title)
          }
        }, 'dsh-notify: tab title decorator')

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-notify',
          order: 1000,
        }, Title))

        // Notifications ask the Host to show a session; the stream carries the
        // request to every open page, which owns the actual navigation.
        ctx.inject(['uiWorkspace'], (scope) => {
          scope.effect(() => {
            if (typeof EventSource === 'undefined') return
            const source = new EventSource('/dsh-notify/reveal')
            source.onmessage = (event) => {
              let data
              try { data = JSON.parse(event.data) } catch { return }
              if (typeof data?.sessionId !== 'string' || data.sessionId === '') return
              try { scope.uiWorkspace.openSession(data.sessionId) } catch { /* session already gone */ }
            }
            return () => { source.close() }
          }, 'dsh-notify: reveal stream')
        })
      },
    }
  },
})
