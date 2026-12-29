# Validation status

Versions tested on 29 December 2026: T3 0.1.18, Codex CLI 0.180.0, Claude Code
2.1.358 and Antigravity CLI 1.6.4. The lockfile may record older versions.

## Automated checks

TypeScript validation, 127 automated tests and the production build. Run
`npm.cmd run typecheck`, `npm.cmd test` and `npm.cmd run build`. The suite covers
planner boundaries, weekly plans, policies and campaign caps, provider normalization, protocol
compatibility, native ownership and Stop, hooks and holds, the hook installer,
watchdog behavior, and HTTP session/origin/CSRF checks.

Inference and reset adapters are simulated. CI runs these checks on Windows and
Ubuntu, starts a real T3 without a subscription login, and tests the containers:
connection through a scoped credential file, password enforcement, remote folders,
persistent settings, worker restart and watchdog survival.

## Real Claude Code turns in a separate T3

The limits below were reached by raising the reserve, not by spending the quota.

| Path | Result |
| --- | --- |
| Native goal reaches the session reserve | Turn held before its next tool call; nothing ran during the hold. |
| Limit lifted | Same turn continued. |
| Stop while held | T3 confirmed the interruption and the hook ended. |
| Goal activated again after a Stop | Same conversation continued. |
| Quota Burn killed during a hold | The watchdog stopped the goal and paused automation. |
| Conversation started by the user | Held when enabled, then released with **Resume now**. |
| Claude session outside T3 | Never held. |

## Not validated end to end

- Codex and Antigravity turns held by Quota Burn's own hook. Both hold paths have
  simulated tests only. A Codex turn held for 11 minutes by a similar hook did
  continue in T3.
- Weekly plans over a real week, and goals crossing several real resets.
- Codex plans that report only a weekly quota.
- Reset-credit redemption for Codex or Claude, including uncertain outcomes.
- ARM64 and macOS installations.

The Claude credit bridge uses version-dependent provider endpoints. Simulated
contract tests do not establish compatibility with all live accounts or releases.
Usage estimates, provider reporting delays and interruption latency can cause
forecast errors and threshold overshoot.
