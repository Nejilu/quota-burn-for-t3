# Quotaburn for T3

A companion to [T3 Code](https://github.com/pingdotgg/t3code) that schedules
goals around subscription quota resets. It lists the goals already running in T3,
continues the one you choose after each reset, and pauses your conversations at a
limit that you set once per account. It also measures what each conversation really
costs: working time without the pauses, and weekly quota by account.

The interface is in English, with dark and light themes. The application uses
React, Node.js and SQLite. Native Windows/Linux launchers and a Linux Docker
deployment are included. Use T3 on the same machine or connect to a separate
T3 server. See [Linux and containers](docs/PORTABILITY.md) for installation.

## Provider support

| Account | Status |
| --- | --- |
| Codex with ChatGPT Plus | Session and weekly quotas, native goals. |
| Codex plans that report only a weekly quota | Supported by the scheduler; simulated tests only. |
| Claude Code with Claude Pro / Max | Session and weekly quotas, native goals. |
| Antigravity with a Google account | Gemini quotas and Gemini models only. Claude and GPT models offered by Antigravity are ignored. |
| API keys and other usage-based accounts | Not supported as subscription budgets. No paid-usage fallback. |

[Validation](VALIDATION.md) lists what was tested with real accounts.

As of **16 October 2026**, OpenAI lists no five-hour limit for Codex Pro;
Claude Pro/Max has session and weekly limits. Plan rules can change: check the
actual windows reported by T3 and the official
[Codex pricing](https://developers.openai.com/codex/pricing/) and
[Claude subscription documentation](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-or-max-plan).

The defaults of **16 weekly points per Codex or Antigravity window** and **13 per
Claude window** are adjustable estimates, not provider guarantees. There is no verified universal
13% ratio for Claude.

## Install on Windows

Requirements: Windows x64/arm64, Git, Node.js **22.14+**, and a supported subscription.
T3, Codex CLI and Claude Code are installed as local dependencies; global CLI
installations are left alone.

```powershell
git clone https://github.com/Nejilu/quotaburn.git
cd quotaburn
npm.cmd ci
npm.cmd run build
```

Double-click **Start-Quotaburn.cmd**. It starts local T3 if needed, starts
Quotaburn in the background and opens **http://127.0.0.1:4317**.
T3 is at **http://127.0.0.1:3773**.

A fresh installation starts in **Observation mode**: it reads quotas and computes
decisions without automatically starting goals or using reset credits.

## Install on Linux

Use a current Debian/Ubuntu environment (x64 or arm64), Node.js 22.14+ and Git.
Minimal systems also need `libatomic1` and CA certificates. The launcher selects
the matching bundled T3/Codex binaries.

```sh
git clone https://github.com/Nejilu/quotaburn.git
cd quotaburn
npm ci
npm run build
npm exec -- codex login
npm run t3:start
npm run burn:start
```

Open `http://127.0.0.1:4317`. `npm run t3:open` prints a one-time local T3 pairing
link; on a headless server, use an SSH tunnel to the same loopback ports. Stop with
`npm run burn:stop` and, separately, `npm run t3:stop`.

## Docker / separate T3 server

The included Compose deployment runs Quotaburn and its independent watchdog,
with persistent SQLite storage. It connects to an existing T3 server using a
private credential file; no T3 database or project volume is required.

See [container setup](docs/PORTABILITY.md#docker-compose) for credentials,
networking and hosted access. Quota reads, campaigns and goals use T3 remotely.
Reset-credit operations additionally require configured local access to provider
credentials/binaries; they are disabled in the default remote-only image.

## Connect and configure

Goals and campaigns list subscription accounts, identified by email when available
or their T3 profile otherwise. Multiple T3 profiles using the same account share
one entry; new goals use its main profile rather than an integration-specific one.

1. Sign in to Codex with your ChatGPT account. Existing authentication in your
   Codex home is reused; otherwise run `npm.cmd exec -- codex login`.
2. Open T3 with **Start-T3.cmd**, which generates a one-time browser pairing link.
   Opening port 3773 directly may show a pairing-token form. Pairing the browser
   and signing in to a provider are separate operations.
3. In T3, turn off automatic usage-limit recovery (`autoResumeLimitedThreads`).
   Quotaburn needs to control when managed work resumes.
4. In Quotaburn, open **Conversations**. Check both quota windows and set the
   limits of each account.
5. In **Goals**, choose a conversation already running in T3 and check **Keep going
   until it is done**, or click **New goal**, then **Start**. Only one goal is active
   at a time.
6. Confirm **Automation on** when Quotaburn asks.

| Page | Use |
| --- | --- |
| Goals | Conversations in `/goal` or persistent effort, started in T3 or in Quotaburn. |
| Conversations | Each account with its quotas, its limits and what runs on it in T3. Pause, resume, and choose how a shared profile changes account. |
| Campaigns | Optional. A period when chosen goals can use quota outside the weekly plan. |

Approvals and model output remain in T3. Default permissions require approval.
Claude setup and troubleshooting are in [Configuration](docs/CONFIGURATION.md).

## Hold turns at a limit

Quotaburn can suspend a turn in place and let it continue after the reset. This
uses each agent's own hooks. Without them, it uses T3's Stop and resumes later.

```powershell
npm.cmd run hooks:install
```

This adds one hook to Codex, Claude Code and T3's Antigravity profiles, and keeps
your other settings. Codex asks you to approve a new hook: run `codex`, then
`/hooks`. Remove them with `npm.cmd run hooks:install -- --remove`.

| Limit | Managed goal | Your own T3 conversations |
| --- | --- | --- |
| 5-hour limit | Held | Held if enabled for the account |
| Weekly limit | Stopped, then replanned | Held if enabled for the account |

The **Conversations** page controls your own T3 conversations, without any goal or
campaign. Check **Pause at the limit** for an account to pause them at its limits.
You can also **Pause** or **Resume** a running conversation at any time, or keep one
paused after the reset. Automatic pauses are off by default. Sessions outside T3 are
never held. See [Hooks](docs/CONFIGURATION.md#hooks) for details and a separate T3 server.

## Share a T3 profile between Codex accounts

With two or more ChatGPT accounts, one T3 profile can use them in turn. At the
limit of one account, the hook holds the turn, the profile changes account, and the
same turn continues. When every account is at its limit, it waits for a reset. By
default it waits for the account in use when that costs less than an hour: each account
then serves two 5-hour windows in a row, with half as many changes. You can also switch
account yourself on the **Conversations** page.

This needs T3 on Linux and the hook above. See
[Shared Codex profile](docs/CONFIGURATION.md#shared-codex-profile) for the setup,
its costs and a warning about OpenAI's terms.

## Scheduling

| Mode | Behavior |
| --- | --- |
| As soon as possible | Runs now, waits at the limits, and continues after each reset. Default for new goals and T3 goals. |
| Weekly plan | Estimates when work must begin to spend the planned weekly quota before reset. |
| During a campaign | Waits for a campaign that includes the goal. |
| Immediate campaign | Runs now until the account limits, its optional cap, or the weekly reset. |
| Scheduled campaign | Runs within optional start/end dates. Blank start means now; blank end means no end date. |
| Before planned reset | Uses a chosen deadline, for example before a manual reset credit expires. Applying the credit remains a separate opt-in rule. |
| Test one turn | Explicitly confirmed diagnostic in a separate conversation; consumes real quota. |

Account defaults:

| Setting | Default |
| --- | --- |
| 5-hour limit | 3% remaining |
| Weekly limit | 1% remaining |
| Weekly plan | One share of 90%, before the weekly reset |
| Time to use one full window | 60 minutes |
| Start ahead of deadline | 60 minutes |
| Quota refresh | 60 seconds |
| Goal turn/duration limits | Unlimited |
| Campaign cumulative cap | Unlimited when blank |
| Automatic reset credit use | Off |

The **weekly plan** splits each week's quota into shares. Each share is used at the
start of the week, after a delay, or before the weekly reset. For example, 50% at
the start and 50% before the reset: if the provider resets quotas early, the first
half was not wasted, and the next week starts with a new first share. See
[Weekly plan](docs/CONFIGURATION.md#weekly-plan).

The scheduler accounts for partially used sessions and the usable portion of the
last session before the weekly reset. Forecasts depend on your usage estimates;
they are not a guarantee of exhausting a quota. Thresholds can be overshot between
quota refreshes and acknowledgement of Stop.

See [Configuration](docs/CONFIGURATION.md) for the decision loop, pause/resume
behavior, campaign caps and reset rules.

## Stop and restart

Closing the browser leaves the services running. Keep the PC awake; no Windows
startup task is installed.

- **Stop-Quotaburn.cmd** pauses automation, requests Stop for managed work and
  stops Quotaburn. T3 stays available. Automation remains paused on restart.
- **Stop-T3.cmd** stops T3 and its agents, including manual work. Finish that work
  before using it.

Native local data lives in `.runtime/` and is excluded from Git. Native defaults
accept loopback access only. Hosted access requires a password file and an
explicit public origin; use HTTPS through your reverse proxy. See
[Linux and containers](docs/PORTABILITY.md).

## Development and validation

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
```

The lockfile records the T3, Codex CLI and Claude Code versions. Compatibility is checked by protocol and capabilities, without an
exact-version allowlist. Breaking upstream API changes can still require updates.

- [Development, local data and backups](docs/DEVELOPMENT.md)
- [Validation status and untested paths](VALIDATION.md)

MIT licensed. Independent project; not affiliated with T3 Code, OpenAI, Anthropic or Google.
