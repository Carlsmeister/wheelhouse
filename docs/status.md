# Console status

What each status on a console card means, where the board gets it for each kind of agent, and
what real agents were seen to do. `exactStatus` in `shared/agents.js` is the code behind the
"exact" and "estimated" marks below: a pill the board only estimates says so in its tooltip,
"Estimated from its output".

## The six states

| Pill | Means |
|---|---|
| **Ready** | The agent is at its prompt, waiting for the next job. |
| **Working** | The agent is busy with a turn. |
| **Needs you** | The agent asked something and waits for your answer. |
| **Done** | The agent finished its turn and its answer is there to read. |
| **Paused** | You paused the console; the process is stopped until you resume it. |
| **Stopped** | The console is not running. |

How each one looks, Needs you's ring, head and dot included: [DESIGN.md](../DESIGN.md).

## Where each status comes from

| Agent | Ready | Working | Needs you | Done |
|---|---|---|---|---|
| **Claude Code** (hooks) | exact: SessionStart, and the idle notice (`idle_prompt`) while Working | exact: UserPromptSubmit, PreToolUse, PostToolUse | exact: a Notification of type `permission_prompt` or `elicitation_dialog`, or one without a type; its menu read off the screen usually gets there first. Other Notification types (`auth_success`) change nothing | exact: Stop |
| **Codex** (OSC 9 notifications) | estimated: 2.5 s without output | estimated: output | exact: the approval notice ("Approval requested…", "Codex wants to edit…"), or its menu read off the screen | exact: the turn-complete notice, which also ends a Needs you |
| **Gemini and every other catalogue agent** | estimated: 2.5 s without output | estimated: output | estimated: a numbered or pointer menu read off the screen | estimated: the first 2.5 s without output after a turn started, by a prompt or a Return typed after text ([README](../README.md#supported-agents)) |
| **Plain shell** | estimated: 2.5 s without output | estimated: output | not supported | not supported |

- **Paused and Stopped are exact for every agent**: the board pauses and stops the process itself.
- **Every agent's Done fires its wires**, exact or estimated. An estimated Done holds through
  nothing: output after it sets Working, and the quiet after that settles Ready.
- **Codex's Done holds through its redraw only.** Codex redraws as its turn ends, so output in the
  2 s after the turn-complete notice leaves Done standing. Output after that is taken for a turn
  Codex started by itself, such as a message queued during the last one: it sets Working, and
  that turn's notice sets Done again. A key pressed in its console moves Done to Ready, a prompt to
  Working.
- **Codex's notices are unverified.** The board asks Codex for them per session with `-c` flags
  (`tui.notifications`, `tui.notification_method="osc9"`, `tui.notification_condition="always"`). The byte sequences the board reads
  are modelled from strings in the Codex binary, never captured from a real Codex run. If the
  notices never arrive, Needs you comes only from the screen yet still shows as exact, and Done
  never comes.
- **Gemini's states could be exact**: Gemini CLI has hooks, OSC 9 notifications and window-title
  icons, and any of them could replace the estimate.

## The hold

Needs you stands while its question is unanswered: output, quiet, a tool hook (a sub-agent's
included) and the idle notice never clear it. A key that answers (Return, Esc, Ctrl-C, a digit, or a
single letter on an agent without hooks), a button on the board, the Stop button or the end of the
turn releases it, while a prompt sent meanwhile waits behind the question; after release the board
or the agent's next signal sets the status.

## Known limits

- **A question without a menu is never Needs you on an estimated agent.** The board reads only
  numbered or pointer menus off the screen. A question asked in prose reads as Working, then
  Done when a turn is open, and that Done fires the console's wires, so a wire hands the work on
  while the agent waits for an answer; with no turn open it reads as Working, then Ready.
  Claude Code asks in prose too, and then its turn ends: Done, not Needs you.
- **Claude Code's permission notice comes 6 s after its menu.** Measured twice: 6.02 s from the
  menu's first frame to the server applying the `permission_prompt` Notification. The screen
  reading sets Needs you about 0.15 s after the menu, so the card is right long before the
  notice. Answered at 0.15 s and at 5 s, no notice came. Answered at 6.00 s, the notice
  landed 20 ms after the answer and set the hold again: the card said Needs you through the rest
  of the turn, 2.7 s, until Stop. A longer turn would hold it longer.
- **Esc can leave Claude Code at Working.** Claude fires no hook for an interrupt. After the
  board's Stop button (which sends Esc) the board looks for Claude's interrupt note in its
  transcript 1.2 s and 3.5 s later; an Esc typed in the terminal gets no look-up at all and leaves
  Working as it is. The look-up reads only
  transcripts under `~/.claude/projects` and the board's own account profiles. In the observation
  the transcripts lay elsewhere (`CLAUDE_CONFIG_DIR` pointed at another profile). The note landed
  0.9 s and 3.6 s after Stop: the second one after the board's last look, so even a readable
  transcript would have left Working standing. No idle notice followed within 80 s.
- **A plain shell reads Ready while a silent command runs**, such as `sleep`, and Working for
  2.5 s when its prompt comes back.
- **A Codex redraw that runs past 2 s reads as a new turn**: Done gives way to Working, then
  Ready. The 2 s is a guess, never measured on real Codex output.

## Observed 2026-12-01

Every row below was observed on that date. How: a scratch script started the board server on a spare port with a throwaway
`WHEELHOUSE_DATA`, opened each console over `/ws/pty` in its own throwaway folder (never
the board's Auto-approve), typed through `/api/pty/<id>/input` and `/stop`, and logged every change of
`status` and `ask` from `/api/sessions` (polled every 250 ms) and from `/ws/events`. A second
headless terminal timed the menu's first frame, and a logging hook in each Claude folder timed
every hook Claude fired.

Claude Code 2.1.333, in folders that set `permissions.defaultMode` to `default` (so every write
asks) and allowed `sleep`, `seq`, `echo` and `printf`. Times are seconds from the prompt.

| Agent | Scenario | Sequence | Against the definitions |
|---|---|---|---|
| Claude Code | start | folder-trust menu → Needs you +0.15 s after the menu; answered → Ready at SessionStart, 0.7 s later | matches |
| Claude Code | quiet work | Working +0.01; PreToolUse (`sleep 20`) +4.4; Claude moved the sleep to the background and ended its turn: Done +7.2. When the sleep ended Claude took a turn by itself: Working +26.1, Done +26.8 | matches; the 20 s of quiet show as Done, because Claude chose to stop waiting |
| Claude Code | output burst | Working +0.01; PreToolUse (`seq 300`) +2.1; Done +9.2 | matches |
| Claude Code | question | Working +0.00; Claude asked "A or B?" in prose: Done +3.8, no menu, no Needs you; typed "A": Working +0.00, Done +2.2 | matches; a prose question reads Done (Known limits) |
| Claude Code | permission prompt | Working +0.00; PreToolUse (Write) +1.9; menu +2.0; Needs you +2.1 (screen); `permission_prompt` +8.0 (menu + 6.02 s); answered with 1 at menu + 15 s: Working 0.16 s after the answer (PostToolUse); Done +18.7 | matches |
| Claude Code | permission prompt, answered at 6 s | menu +2.2; Needs you +2.3; answered with 1 at menu + 6.00 s; `permission_prompt` applied at menu + 6.02 s; PostToolUse left Needs you standing; Done (Stop) 2.7 s after the answer | **mismatch**: Needs you after the answer (Known limits) |
| Claude Code | permission prompt, answered at 0.15 s | menu +3.3; Needs you 0.15 s after the menu; answered with 1 at 0.15 s; Working 0.11 s after the answer; Done +6.0; no Notification within 25 s | matches: Needs you did not come back |
| Claude Code | permission prompt, answered at 5 s | menu +3.6; Needs you +0.15 after the menu; answered at 5.0 s: Working 0.19 s later; no Notification | matches |
| Claude Code | permission prompt, the profile's own settings (auto mode) | no menu: auto mode allowed the write. Working +0.00; Done +12.7; `idle_prompt` 60 s after Stop changed nothing | matches; no question to observe |
| Claude Code | completion | Done in all 13 turns that ended, each within 0.04 s of the Stop hook | matches |
| Claude Code | interruption | the Stop button (Esc) 0.9 s into a foreground `sleep 20`: Working held 12 s until the console was closed; again 0.7 s in: Working held 80 s, no hook, no idle notice | **mismatch**: Working after Stop (Known limits) |
| Plain shell (zsh) | quiet work | `sleep 10`: Working while it echoes, Ready +2.6 while the sleep still runs; the prompt's return at +10.2: Working, Ready +12.7 | matches; estimated |
| Plain shell | output burst | `seq 1 100000`: Working +0.00, Ready +2.8 | matches |
| Plain shell | question | `read -p 'Continue? ' x` is a zsh error ("no coprocess"); zsh's own `read 'x?Continue? '` and a numbered menu printed with `printf`, each waiting for input: Working, then Ready +2.5, never Needs you; answering: Working, Ready +2.5 | matches: Needs you is not supported |
| Plain shell | permission prompt | none: a shell has no permission prompt | not applicable |
| Plain shell | completion | the prompt's return: Working, Ready 2.5 s after it | matches; Done is not supported |
| Plain shell | interruption | Ctrl-C during `sleep 10`: Working +0.01, Ready +2.5 | matches |
| Codex | all | not observed: the Codex account is at its usage limit until 2026-12-03 18:20, so the OSC 9 bytes the board reads are still modelled, not captured | not observed |
| Gemini CLI | all | not observed: not installed, never signed in, and replaced by Antigravity CLI for unpaid and Google One users on 2026-06-18 | not observed |
