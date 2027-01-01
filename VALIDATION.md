# Validation status

Versions tested on 29 and 30 December 2026: T3 0.1.18, Codex CLI 0.180.0, Claude Code
2.1.358 and Antigravity CLI 1.6.4. The lockfile may record older versions.

## Automated checks

TypeScript validation, 148 automated tests and the production build. Run
`npm.cmd run typecheck`, `npm.cmd test` and `npm.cmd run build`. The suite covers
planner boundaries, weekly plans, policies and campaign caps, provider normalization, protocol
compatibility, native ownership and Stop, hooks and holds, the shared Codex profile, the hook installer,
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
| Hold across a real session reset | Held for 2 h 46 min, then the same turn completed its goal. Claude Code repeated its old reading for 20 minutes after the reset; 0.4.1 no longer waits for it. |
| Old reading repeated after the reset (simulated reading) | Same turn continued one minute after the announced reset. |
| Stop while held | T3 confirmed the interruption and the hook ended. |
| Goal activated again after a Stop | Same conversation continued. |
| Quotaburn killed during a hold | The watchdog stopped the goal and paused automation. |
| Conversation started by the user | Held when enabled, then released with **Resume now**. |
| Claude session outside T3 | Never held. |

## Real Codex and Antigravity turns in a hosted T3

Quotaburn 0.4.0 with T3 0.1.18, on Linux. Two Codex accounts and one Antigravity
account each ran a small goal, started by a weekly share at the start of the week.

| Path | Result |
| --- | --- |
| Codex goal reaches the session reserve | Held before its next model request; nothing ran for about a minute. |
| Antigravity goal reaches the session reserve | Held before its next tool call; nothing ran for 50 seconds. |
| Limit lifted | The same run continued and completed its goal without a Stop or a new message. |

## Real turns in a shared Codex profile

Quotaburn 0.5.0 with T3 0.1.18, on Linux, with two ChatGPT accounts. The limits were
reached by raising the thresholds, not by spending the quota.

| Path | Result |
| --- | --- |
| Conversation started by the user, two account changes | One turn and one message; every command ran once and the answer was complete. |
| Managed single turn, two account changes | Same result; usage moved to the account in use. |
| Both accounts at their limit, then one available | Held for 29 seconds without any model request, then the same turn continued on that account. |
| Prompt cache after a change | Not kept. These short conversations showed 96 to 99%, but almost all of it was the common instructions. In 28 changes made by hand in long conversations, within 30 minutes, the median was 14%. |
| Time to change account | About one second. |

## Not validated end to end

- A shared Codex profile over real resets or over several days, and two 5-hour windows in
  a row on each account.
- **Switch** between the accounts of a shared profile. Simulated tests only; it uses the
  same change as the tests above.
- Goals started in T3, persistent effort and their continuation after a real limit.
  Simulated tests only.

- Codex and Antigravity holds longer than about a minute. A Codex turn held for
  11 minutes by a similar hook did continue in T3.
- Weekly plans over a full week, and goals crossing several real resets.
- Codex plans that report only a weekly quota.
- Reset-credit redemption for Codex or Claude, including uncertain outcomes.
- ARM64 and macOS installations.

The Claude credit bridge uses version-dependent provider endpoints. Simulated
contract tests do not establish compatibility with all live accounts or releases.
Usage estimates, provider reporting delays and interruption latency can cause
forecast errors and threshold overshoot.
