/**
 * Bring the Harness window to the front when a notification button is used.
 *
 * The Desktop app registers the `dsh:` URL scheme and enforces a single
 * instance, so handing the scheme to the system opener reaches the running
 * app, which focuses its own window — that works on Wayland, where no
 * external window activation is possible. Window lookup and the browser are
 * only fallbacks for installations without the Desktop app.
 */
import { spawn } from 'node:child_process'

const DESKTOP_SCHEME = 'dsh://open'
const WINDOW_NAME = 'DeepSeek Harness'

/**
 * Run one short-lived helper and collect its output.
 * @param {string} command - executable name resolved on PATH.
 * @param {readonly string[]} args - argv.
 * @param {number} [timeout] - kill after this many ms.
 * @returns {Promise<{ code: number | null, stdout: string }>}
 */
function run(command, args, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout })
    let stdout = ''
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.on('error', reject)
    child.on('close', (code) => { resolve({ code, stdout }) })
  })
}

/**
 * Activate a window through kdotool (KDE Wayland) or xdotool (X11).
 * @param {string} command - helper binary.
 * @returns {Promise<boolean>} whether a window was activated.
 */
async function activateWindow(command) {
  try {
    const args = command === 'kdotool'
      ? ['search', '--name', WINDOW_NAME]
      : ['search', '--onlyvisible', '--name', WINDOW_NAME]
    const found = await run(command, args)
    const ids = found.stdout.split('\n').map((line) => line.trim()).filter((line) => /^\d+$/.test(line))
    if (ids.length === 0) return false
    const activated = await run(command, ['windowactivate', ids[0]])
    return activated.code === 0
  } catch {
    return false
  }
}

/**
 * Focus the Harness window, falling back to opening its URL in a browser.
 * @param {string | undefined} url - advertised Web GUI URL, when one is known.
 * @returns {Promise<'desktop' | 'window' | 'browser' | 'failed'>} which path won.
 */
export async function revealHarness(url) {
  try {
    const opened = await run('xdg-open', [DESKTOP_SCHEME], 4000)
    if (opened.code === 0) return 'desktop'
  } catch {
    // no desktop handler for the scheme
  }
  if (await activateWindow('kdotool')) return 'window'
  if (await activateWindow('xdotool')) return 'window'
  if (typeof url === 'string' && url.length > 0) {
    try {
      const opened = await run('xdg-open', [url], 3000)
      if (opened.code === 0) return 'browser'
    } catch {
      // no opener available
    }
  }
  return 'failed'
}
