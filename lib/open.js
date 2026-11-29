/**
 * Bring the Harness window to the front after a notification button is used.
 *
 * There is no portable "focus this app" protocol: X11 exposes window search
 * through xdotool, Wayland does not, and the Desktop app may not own a browser
 * tab. Try the window first, then hand the URL to the system opener.
 */
import { spawn } from 'node:child_process'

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
 * Focus the running Harness window, or open its URL when no window can be found.
 * @param {string | undefined} url - advertised Web GUI URL, when one is known.
 * @returns {Promise<'focused' | 'opened' | 'failed'>} what actually happened.
 */
export async function openHarness(url) {
  try {
    const found = await run('xdotool', ['search', '--onlyvisible', '--name', WINDOW_NAME])
    const ids = found.stdout.split('\n').map((line) => line.trim()).filter((line) => /^\d+$/.test(line))
    if (ids.length > 0) {
      const activated = await run('xdotool', ['windowactivate', ids[0]], 3000)
      if (activated.code === 0) return 'focused'
    }
  } catch {
    // no xdotool, or a Wayland session where X11 window lookup cannot work
  }
  if (typeof url === 'string' && url.length > 0) {
    try {
      const opened = await run('xdg-open', [url], 3000)
      if (opened.code === 0) return 'opened'
    } catch {
      // no opener available
    }
  }
  return 'failed'
}
