# dsh-notify

Desktop notifications for DeepSeek Harness on Linux, plus a matching tab-title
marker for the Web UI.

**English** — The Host half listens for approval requests, user questions, turn
ends, runtime errors and goal changes, and shows each one with `notify-send`.
The browser half prefixes the tab title with `🔔` (any pending interaction),
`⏳` (running), `✅` (finished, unread) or `❗` (failed, unread). The completion
mark clears as soon as the page is visible and focused again, because it reuses
DSH's own unread-completion state.

**中文** — Host 半边监听审批、提问、回合结束、运行错误与目标变化，用
`notify-send` 弹出系统通知；浏览器半边给标签页标题加状态前缀。完成标记复用了
DSH 自带的"完成未读"状态，页面重新可见并聚焦即视为已读。

## Install

```sh
dsh plugin --profile desktop add github:pluvium27/dsh-notify
```

Or point **Plugins → Add plugin** at this directory. The bundle needs
`notify-send` (libnotify 0.8+ for action buttons) and a freedesktop notification
server; `xdotool` and `gdbus` are optional.

## Requirements

- Linux with a freedesktop notification server (`org.freedesktop.Notifications`,
  present on KDE and GNOME) and `notify-send` on `PATH`.
- `gdbus` is optional; without it a pending notification is left for you to
  dismiss instead of closing automatically when you answer.
- `libnotify` 0.8 or newer for the "open DSH" button (`notify-send -A`); older
  versions silently fall back to a notification without the button.
- The Desktop app handles the `dsh:` scheme, which is how the "详情" button
  focuses it (single instance, works on Wayland). Without the Desktop app the
  button tries `kdotool` (KDE Wayland) or `xdotool` (X11), then the browser.

## Configuration

The row is `dsh-notify`. Override it in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-notify
  name: dsh-notify
  config:
    notifyOnTurnEnd: false   # approvals and questions only
    includeSubagents: false  # keep background agents quiet
    closeOnAnswer: false     # leave the notification up after you answer
```

| Field | Default | Meaning |
|---|---|---|
| `appName` | `DeepSeek Harness` | Application name the notification server shows. |
| `language` | `zh` | Notification text language; `zh` or `en`. |
| `separator` | `''` | Title separator before an attribute (tool name, subagent); empty uses the language default, `::`. |
| `subjectSeparator` | `''` | Title separator before the session name; empty uses the language default, `@`. |
| `icon` | `''` | Notification image path or stock icon name; empty uses the bundled artwork. |
| `notifyOnApproval` | `true` | Tool approval requests; urgency `critical`, no expiry. |
| `notifyOnQuestion` | `true` | Structured user questions from the agent. |
| `notifyOnTurnEnd` | `true` | One notification per finished turn. |
| `notifyOnError` | `true` | Runtime errors outside a finished turn. |
| `notifyOnGoal` | `true` | Goal completed or blocked. |
| `notifyOnAbort` | `false` | Interrupted turns: user cancel, parent cancel, hook cancel, or session disposal. |
| `includeSubagents` | `true` | Subagent sessions notify too, marked as `子代理`/`Subagent` plus a short id. |
| `approvalTimeout` | `0` | Approval expiry in ms; `0` keeps it until answered. |
| `questionTimeout` | `0` | Question expiry in ms. |
| `turnTimeout` | `8000` | Completion expiry in ms. |
| `errorTimeout` | `12000` | Error expiry in ms. |
| `goalTimeout` | `8000` | Goal expiry in ms. |
| `closeOnAnswer` | `true` | Close the notification once the approval/question settles. |
| `openButton` | `true` | Put a "详情" button on approval and question notifications; clicking focuses the Desktop app and switches the page to that session, falling back to `kdotool`/`xdotool`, then the GUI URL in a browser. |
| `answerFromNotification` | `true` | Settle tool approvals (批准一次 / 不批准) and yes/no intent questions (plan review, CUA approvals) from the notification buttons. The in-page card stays available; whichever answers first wins. Other questions, including `ask_user_question` batches, keep the "详情" button only. |
| `maxBodyChars` | `180` | Trim point for the notification body. |

Titles read `state@session` with attributes appended by `::`:

```
审批请求::bash@修登录 bug
等待应询@修登录 bug
已完成@修登录 bug
已完成@修登录 bug::代码审查员     (subagent)
轮次终止@修登录 bug
```

Notifications coalesce per session and kind: a new approval replaces the previous
one instead of stacking, and one failed turn produces a single notification even
though DSH reports the error twice.

## Limitations

- Tool approvals and yes/no intent questions (CUA approvals, plan review) can
  be settled from a notification. Ordinary `ask_user_question` batches cannot:
  their answers belong to the browser-side answerer, and the Host only exposes
  `userQuestions.answer()` for timed questions that already turned pending.
- When a notification answers first, the in-page card can stay visible until
  the tool result arrives; answering twice is harmless, the first answer wins.
- Notifications still appear while the page is focused; there is no presence
  channel from the browser to the Host yet.
- The tab title only reflects the session currently open in the main view.
- A long-running back-and-forth produces one completion notification per turn.
  With background agents that is the main source of noise: set
  `notifyOnTurnEnd: false` or `includeSubagents: false` when it gets busy.
- The completion body is the first plain paragraph of the answer: Markdown
  headings, tables, code blocks, emphasis and links are flattened or dropped,
  and long text is trimmed.

## License

MIT — see [LICENSE](LICENSE).
