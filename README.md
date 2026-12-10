# session-goal

A Claude Code mod that gives a session one goal, shows it above the prompt and in the sidebar title, judges completion after each turn, and points you to a new session when the goal is done.

Unlike the built-in `/goal`, it never makes Claude keep working. It only judges and suggests.

## Install

At the prompt of a terminal session:

```
/plugin install session-goal --marketplace YH-Seo/session-goal
```

From a shell:

```bash
claude plugin install session-goal --marketplace YH-Seo/session-goal
```

## Usage

| Command | What it does |
| --- | --- |
| `/session-goal <goal and done condition>` | Sets the goal and renames the session to `목표: ...` without a chat turn (falls back to asking Claude) |
| `/session-goal` | Shows the current goal |
| `/session-goal clear` | Clears the goal |
| `/session-done` | Marks the goal done, renames the session to `[완료] ...` without a chat turn (falls back to asking Claude), then archives the session |

When a session has no goal, the first answered turn makes one extra model call that reads the conversation and infers a goal. The band above the prompt then shows `추정 목표: ...` with a button to set it as the session goal and one to skip. If the conversation is too short to tell, the band keeps the plain hint and the next answered turn tries again, up to three calls a session. Once a goal is inferred, no more calls run, and the suggestion stays in the band across restarts until you set or skip it.

After each answered turn, one extra model call reads the conversation and judges the goal. When it looks met, the band above the prompt shows the reason with three buttons: finish and open a new session, finish only, or reject the verdict. Every finish ends by archiving the session (`archive_session` with `self`). Finish and open a new session opens it with the handoff prefilled first, then archives this one, since archiving ends the session.

When the work has clearly moved away from the goal, the same judgement can recommend a different goal instead. The band then shows the proposed goal next to the current one with two buttons: change the goal, or keep the current one. While the proposal waits for an answer, no further judgement runs. After you keep the goal, the next judgements are told so and propose again only on new evidence.

When you finish, a side call that reads the conversation (`$.model.fork`, nothing is added to the chat) writes a handoff prompt in a ```` ```handoff ```` block, and the plugin renames the session itself. The new session opens with that prompt already in its input box (`claude://code/new?q=...`), so you only press send. With nothing to hand off, the new session opens empty. When the side call gives no usable reply or the rename is refused, the plugin asks Claude in the chat for only the part that failed, and archives the session 1.5 seconds after that turn ends.

When archiving goes wrong, the finish stops there: a toast and the band say why (the app refused it, the session is pinned or still working, or the new session did not open), and the band offers to retry the archive or open the new session by hand.

## Across restarts

The goal is kept in the plugin's own store under the session's id, so it comes back when the app restarts or the session is resumed. A finished goal is kept too, card and handoff included, so you can still open the next session from it later. `/session-goal clear` is the only thing that removes a session's row on purpose; rows of sessions untouched for 90 days are dropped at the next start.

## Limits

- Archiving asks for approval unless the session runs in bypass permissions or auto mode, and the app refuses it for a pinned session or, without that approval, one open on screen.
- Opening a new session uses the `claude://code/new` link through macOS `open`, so that button works on macOS with the Claude desktop app only.
- The goal inference adds up to three model calls per session that starts without a goal, and stops at the first inferred goal.
- The automatic judgement adds one model call per turn in sessions that have a goal.
- Finishing a goal adds one model call over the whole conversation for the handoff, at low effort.
- The handoff is cut at 4,000 characters to keep the link short.
- The goal of each session is kept in the mod's store (at most 200 sessions), so it comes back after the app restarts.
- The UI text is in Korean.
