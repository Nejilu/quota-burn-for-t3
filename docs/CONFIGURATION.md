# Configuration

## Accounts and connection

Quotaburn discovers enabled provider instances through T3, locally or remotely. Instances with
the same account identity are grouped within their provider. Each provider keeps
its own budget. Other clients using the same subscription consume the
same quota, including clients on another machine.

Quota-driven work requires an authenticated account with a fresh **weekly** window.
A session window is used when the plan has one. A window that no request has
opened yet counts as unused. Missing or invalid values block starts. A provider being visible in
T3 does not establish that its subscription quotas are available.

Models, effort options and permissions come from T3's provider catalog. Save
separate goals for different providers. Only one goal is selected globally; there
is no priority queue or fallback to another saved goal when it finishes.

### Limits

Each account has one pair of limits: the 5-hour quota and the weekly quota to leave
unused. Set them on the **Conversations** page, under each quota. Goals, campaigns, held conversations and
account changes all use them. The defaults are 3% and 1%.

Before 0.7, goals, campaigns and conversations had separate values. The update keeps
the values of conversations. The weekly quota that goals had to keep becomes an
unscheduled part of the weekly plan, so that goals do not spend more than before. An
account excluded from automatic scheduling becomes a paused account.

**Precision with Codex.** A request counts only once it has ended, and Codex reports the
quota from before it. From 8 points above the 5-hour limit, and 1 point above the
weekly one, Quotaburn therefore reads the quota again before each request, which takes
about 2 seconds. It stops once the quota left is at the limit. The request that reaches
it can go 1 point below, and a very large one 2 or 3.

**Pause account**, behind the gear of an account, stops all use by Quotaburn, including by
a shared profile.

### Claude Code

1. Enable the default Claude instance in T3. If T3 cannot locate Claude, configure
   its binary path to the local `node_modules/@anthropic-ai/claude-code-win32-x64/claude.exe`.
2. Run **Connect-Claude.cmd** and complete subscription sign-in in your browser.
   The launcher uses the default `claudeAgent` instance's configuration directory.
3. Refresh Quotaburn and verify both windows before enabling automation.

For custom instances, authenticate using the same CLI binary and configuration
directory as that instance. The launcher handles only the default instance.
Check for an inherited `ANTHROPIC_API_KEY`: Claude can use API billing instead of
your subscription when that variable is present. See
[Anthropic's subscription setup](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-or-max-plan).

Additional Claude quota windows reported by T3 are enforced conservatively,
including model-specific weekly limits even when another model is selected.
This may delay work unnecessarily.

### Antigravity

1. In T3, open **Settings → Providers**, add Antigravity, install it and sign in
   with Google. Allow usage access so that T3 can read the quotas.
2. Refresh Quotaburn and check the Gemini windows.

T3 reads the quotas with Antigravity's own command. Quotaburn uses T3 only: it
does not read Google credentials or call Google. Only Gemini windows and models
are used. Antigravity has no reset credits.

T3 clears an Antigravity goal when its turn is stopped. After a Stop, Quotaburn
sends a minimal `Continue.` in the same conversation.

## Hooks

A hook is a command that the agent runs before its next step. Quotaburn's hook
asks the local service whether to wait. It sends the conversation identifier, and for
a [shared profile](#shared-codex-profile) the account in use and its latest quota. It
never sends a prompt, tool argument or transcript.

| Agent | Hook | Installed in |
| --- | --- | --- |
| Codex | `PreModelRequest` | `hooks.json` in the Codex home |
| Claude Code | `PreToolUse` | `settings.json` in the Claude home |
| Antigravity | `PreToolUse` | `config/hooks.json` in T3's private profile |

`npm run hooks:install` adds them for the default homes. Repeat `-- --codex <home>`,
`--claude <home>` or `--t3 <home>` for others; `--check` lists the changes without
writing. The first change to a file keeps a `.before-quota-burn` copy. Codex runs a
new or changed hook only after you approve it in `/hooks`. T3 creates the
Antigravity profile when you add the provider, so install the hooks afterwards.

If `/hooks` does not list the hook, open Codex with `codex --no-daemon`: its
background server can be an older version. With a second Codex account in T3 (a
shadow home), opening Codex there can create `slash_command_usage.json` and
`slash_command_usage.lock`. T3 then refuses to start that account until you replace
them with links to the main Codex home.

**Managed goals.** The 5-hour limit, a stale or unreadable quota and other
manual work hold the turn. The weekly limit, a pause, a campaign end and safety
checks still use Stop. If no hook has answered during a run, Quotaburn uses Stop
immediately. If the hook has answered but the turn does not reach it, Stop follows
after 3 minutes, or 30 minutes while a tool runs or T3 waits for you. Time on hold
does not count toward the goal's duration limit.

**Your own conversations.** Use the **Conversations** page. It works in every
automation mode, including Observation.

| Control | Effect |
| --- | --- |
| Pause at the limit | Turn automatic pauses on or off for the account. Off also resumes the conversations held at a limit. |
| Pause | Hold a running conversation at its next step, whatever the quota. |
| Resume | Continue now. If a limit is reached, ignore it until its reset. |
| Auto-resume | Uncheck it to keep a conversation paused after the reset, until you resume it. |

An unknown quota never holds a conversation. A pause ends with its turn: if the answer
finishes first, the pause is removed. The turns that Quotaburn starts are paused from
the **Goals** page. The active goal always waits at the limits, even when automatic
pauses are off for its account.
Claude and Antigravity can only wait before a tool, so an answer without tools
finishes normally.

**After a session reset.** Claude Code can repeat its last reading for 20 minutes or
more. One minute after the announced reset, Quotaburn treats the session as new and
continues. After an hour without a new reading, the quota is unknown again. A new
week always needs a new reading before managed work continues.

If Quotaburn is unreachable, agents continue normally. A turn already on hold
waits up to 30 minutes, and at least 10 minutes past the known reset.

## Shared Codex profile

One T3 profile can run on several ChatGPT accounts. `relay.mjs` starts Codex for this
profile and changes its account between two model requests. The conversation, the turn
and running commands are kept.

**Before you start.** OpenAI's [terms](https://openai.com/policies/row-terms-of-use/)
forbid circumventing rate limits. Using several accounts in turn on the same work may
be treated that way, and could put these accounts at risk.

**Setup**, on a Linux T3 host:

1. Sign in to each account in its own T3 profile, for example `codex` and `second`.
2. [Install the hooks](#hooks). This also copies `relay.mjs` next to `hook.mjs`.
3. In T3, add a Codex profile:

   | T3 field | Value |
   | --- | --- |
   | Command | `/home/me/.quota-burn/relay.mjs` |
   | Config folder | `/home/me/.codex`, the same as the other profiles |
   | Account folder | A new folder, `/home/me/.codex-shared` |
   | Environment variable `QUOTA_BURN_ACCOUNTS` | `codex=/home/me/.codex,second=/home/me/.codex-second` |

   The variable lists each account's T3 profile ID and Codex home. Do not mark it as
   secret: Quotaburn reads the profile IDs from it.
4. Approve the hook for the new folder:
   `CODEX_HOME=/home/me/.codex-shared codex --no-daemon`, then `/hooks`.

Set `QUOTA_BURN_CODEX` in the same profile if `codex` is not on T3's path.

**Your own conversations.** Choose the shared profile in T3. The account changes when
the current one reaches one of its [limits](#limits). This does not need **Pause at
the limit** on the **Conversations** page, and works while automation is off. Conversations in the
accounts' own profiles are unchanged.

**Goals.** Choose the shared profile as the account of the goal. The scheduler applies
each account's limits, weekly plan and campaigns, and records usage on the account
in use. It stops the goal only when no account can continue.

**Switch** on the **Conversations** page moves the profile to another account now. Running
conversations change before their next tool. Without one, the change happens at the first
tool of the next answer. The limits then decide again.

**When every account is at its limit**, the turn waits. Choose what it waits for with
**At the limit**:

| Choice | Effect |
| --- | --- |
| 2 windows per account (default) | Continue on the same account after its reset, if this is at most one hour after the first reset. Each account then serves two 5-hour windows in a row: the end of one and the start of the next. |
| First account available | Continue on the account whose quota comes back first. |

While another account still has quota, the change is immediate. The only exception, with
the default choice, is a reset of the account in use within five minutes.

**What to expect**

- All conversations open in this profile change account together.
- The prompt cache belongs to an account. After a change, Codex reads the whole
  conversation again, except its common instructions. With GPT-6.3 Astra on ChatGPT Plus,
  this took 5 to 8% of a 5-hour quota for 110,000 to 170,000 tokens.
- An account with less than 10% of its 5-hour quota to spend is not used.
- Quotaburn reads the quota again before each request [close to a limit](#limits). A single
  long request can still go past it.
- An account with an unknown quota is not used.
- After a failed change, that account is not tried again for five minutes.

The profile only holds a copy of the current access token, without the refresh token.
Each account's own profile still renews its sign-in, and the relay follows it. Keep
these profiles enabled, and sign in or out there.

## Automatic decision loop

A goal set to **As soon as possible** starts at once and only follows the
account limits. The calculation below is for goals that follow the weekly plan.

Quota windows come from the provider. Quotaburn does not start, reset or extend
the five-hour window itself.

The scheduler checks managed work every two seconds and refreshes provider quotas
every 60 seconds by default (configurable from 30 to 600). An account in use near one of
its limits is read every 20 seconds, except Claude. For each decision:

1. Check that automation is on, the account, the selected goal, T3 occupancy and quota
   validity. Observation computes decisions without dispatching automatic work.
2. Subtract the weekly limit from the remaining weekly quota. If a campaign has
   a cumulative cap, also restrict the budget to its unspent portion.
3. Project capacity from the current session through the relevant deadline
   (weekly reset, or an earlier campaign deadline). Use the current session's
   remaining quota and stop each projected window at that deadline.
4. Limit every projected session by the 5-hour limit and available time. Convert time
   to weekly points using `weekly points per window / time to use one full window`.
   A final 15-minute session is therefore not counted as a whole window.
5. Find the latest start that leaves enough projected capacity to spend the
   budget. Subtract **Start ahead of deadline** from that start. If capacity is
   already insufficient, start as soon as the other checks allow.
6. While work runs, monitor the account limits, campaign limits, goal state and freshness.
   At the 5-hour limit, hold the turn (or Stop it without a hook) until a fresh
   quota after the reset.
   At the weekly limit, stop until the next eligible budget or reset.

Future session boundaries are projections based on the reported session duration;
actual counters and resets remain authoritative. The calculation is repeated
using new readings. It does not learn a usage rate automatically.

**Time to use one full window** estimates consumption speed. **Start ahead of
deadline** adds scheduling margin; it is not an execution time limit. Both default
to 60 minutes. The weekly-point defaults are initial estimates to calibrate
per account, not fixed subscription ratios.

New starts require readings less than three minutes old. Running work is suspended
after five minutes without fresh quota data. T3 keeps a Claude reading for five
minutes, so both limits are five minutes longer for Claude; explicit provider unavailability or
invalid windows can stop it sooner. Quota reporting and Stop latency mean limits
are monitored targets, not exact spending guarantees.

### Weekly plan

Set it behind the gear of an account on the **Conversations** page, for goals that use it. A plan has 1 to 10 shares of the weekly quota:

| Moment | Use |
| --- | --- |
| At the start of the week | As soon as a new weekly window is available. |
| After a delay | From a number of days and hours after the start of the week. |
| Before the weekly reset | As late as possible, using the calculation above. |

- Shares add up and follow the account's real usage. With 30% at the start and 20%
  after two days, Quotaburn stops at 30% used, then continues to 50% after two days.
  Your own usage counts, so a share you already used is not started.
- A share still waits for session quota, and the weekly limit still applies.
- When a share is used, the goal stops and continues with the next share.
- Shares below 100% in total leave the rest for you.
- An early provider reset starts a new week: the plan begins again.
- A goal never carries the previous week's share into a new week.
- Campaigns and goals that run as soon as quota is available ignore the weekly plan.

The default is one share of 90% before the weekly reset.

## Goals, Stop and resume

**Goals started in T3.** A conversation appears in **Goals** by itself when it has a
`/goal`, or when it runs with persistent effort. Its name, text, model and permissions
follow T3. Quotaburn only watches it until you check **Keep going until it is done**:

- At a limit, the turn waits, or changes account in a shared profile.
- If the provider stops it at a limit anyway, Quotaburn continues it after the reset in
  the same conversation.
- If you stop it in T3, if it fails or if it finishes, Quotaburn does not restart it.

T3 reports the state of a `/goal`. Only its `complete` state ends the goal, or its removal
for Antigravity. A state that Quotaburn does not know is shown as stopped. Persistent
effort is recognised by the effort level of the conversation.

Removing it from the list keeps the conversation. It comes back with its next turn.

**Persistent effort** is one long turn without a native goal. Quotaburn sends the text of
the goal as an ordinary message, then `Continue.` if it was stopped. The goal is complete
when this turn ends normally.

**New goal** can use any T3 conversation, including one that is running: the goal starts
when its current answer ends. A conversation belongs to one goal only.

On supported T3 protocol 2 providers, the saved text is sent as `/goal <text>`.
No generic instruction or continuation paragraph is appended. Native providers
continue their own phases; Quotaburn does not send a prompt after every phase.

To stop managed work, the adapter sends T3 **`run.interrupt` with `holdQueue: true`**
for the owned run. Pausing goal metadata alone is insufficient. Codex resumes
through T3's native `/goal resume` handling; Claude and Antigravity use a minimal
`Continue.` follow-up in the same goal conversation.

Activating a different goal pauses the previous selection and requests Stop before
replacement work starts. Completion or a block does not select another goal.
A human message in a managed conversation hands control back: the goal stays active, and
Quotaburn continues it only after a stop at a limit. Manual work on the same account or
repository takes priority over goals that follow the weekly plan or a campaign. Unknown submissions are reconciled with T3 before retrying.

Optional goal limits default to unlimited. A duration limit applies to each native
root turn, not the entire goal. Child agents are excluded from the root-turn count.
Limits are monitored and may be overshot between checks. The internal retry backoff
is unrelated to the provider's five-hour window.

T3's global **`autoResumeLimitedThreads` must be off**. Before managed work starts,
Quotaburn also sets **`continueThreadsAfterServerUpdate: false` on the selected T3
project**. This affects restart recovery for manual chats in that project too.
Other projects and the global restart preference are preserved.

## Overview

The chart shows the quota left on each account: the 5-hour quota over the last 24 hours,
or the weekly quota over the last 10 days. The dashed part is an estimate up to the next
reset. It follows the last 45 minutes for the 5-hour quota, and the last two days for
the weekly one. Both stop at the account's limit.

## Statistics

T3 and the agents show the time since a turn started, which keeps running while a hook
holds it. Quotaburn measures each conversation in T3 every two seconds instead:

- **Worked**: the turn was running. Time held by a hook, or waiting for an approval or
  an answer, counts as **On hold**.
- **Weekly quota**: each rise of an account's weekly quota goes to the conversations
  that were working on it. Several conversations share it by working time, so their
  parts are estimates. Codex reports whole points only.
- **Other**: quota spent while no conversation in T3 was working on the account, for
  example in a terminal or on another computer. Such work is counted with a conversation
  when both happen at the same time on the same account.

Goals show the totals of their conversation. **Statistics** shows every conversation by
hour, day or week. The first start also counts the quota of the last 30 days, as Other.
Readings are kept by hour in the local database, with the title of each conversation.

## Campaigns and reset credits

Campaigns are optional. During a campaign, its goals ignore the weekly plan; the account
limits still apply. Goals that run as soon as quota is available do not need one. Immediate
mode has no dates. Scheduled mode accepts blank start/end dates. Before-reset mode
requires its chosen deadline. A campaign ends at the weekly reset unless continuation
after reset is explicitly enabled.

The **cumulative cap** is measured in weekly quota percentage points. Blank means
no cap. It counts observed account usage while the campaign runs, including work
from other clients, and does not reset when the provider quota resets. Duplicate
a completed campaign to start with a new campaign budget.

Reset credits are opt-in: either a confirmed manual action in Active mode, or an
explicit campaign rule. Rules can specify a time or approaching expiration,
remaining-quota threshold, maximum credits to use and credits to keep.
No reset is redeemed as an installation side effect.

If a reset outcome is unknown, retry **the same operation** from the activity log;
the persisted request ID is reused. Do not create a second redemption intent.
Claude's credit bridge relies on version-dependent endpoints rather than a stable
public API. Neither provider's real redemption path has been validated end to end.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| T3 asks for a pairing token | Run `Start-T3.cmd` or `npm.cmd run t3:open` for a fresh pairing link. |
| Account visible, no automatic work | Verify login, both quota windows, freshness, automation, account limits and an active goal. Read the decision log. |
| A turn is stopped instead of held | Install the hooks. For Codex, approve the hook in `/hooks`. Restart the conversation if its agent was already running. |
| Goal waits for approval | Open its conversation in T3 and respond there. |
| Work does not resume after reset | Refresh quotas; check T3 occupancy, account limits and the selected goal. |
| Port already in use | Use the existing instance or free the port; do not run two checkouts against the same data. |
| Need a connection diagnostic | `npm.cmd run t3:check` reads the API and may register this checkout as a T3 project. It performs no inference or reset. |

Private diagnostics are in `.runtime/*.log`. Review and redact logs before sharing
them; they can contain paths, conversation content or account information.

For native Linux, separate T3 servers and password-protected hosted access, see
[Windows, Linux and containers](PORTABILITY.md). Remote mode disables local reset
bridges unless provider access is explicitly configured.
