# How juggler routes

Every time a session starts (`juggler run`, `juggler pick`, or the `juggler_pick` MCP tool),
juggler looks at the latest reading of every account and decides which one the session should
use. The exact rules, in the order the code applies them, are in
[ARCHITECTURE.md](ARCHITECTURE.md#routing); every setting named here is described in
[configuration.md](configuration.md).

## Providers

Every account belongs to one provider: `claude` (Claude Code), `codex` (Codex on a ChatGPT plan) or
`agy` (Antigravity). A session goes to an account of one provider, chosen in this order:

1. `--provider`, when given.
2. For `juggler run`, the command after `--` when it is one of the `[commands]`, so
   `juggler run -- codex exec "..."` routes to a Codex account. With a different `--provider` it is
   refused.
3. The provider of the `--model` family: `gpt` goes to `codex`, `gemini` to `agy`, and `opus`,
   `sonnet`, `haiku` and `fable` to `claude`.
4. `claude`.

`juggler run --model gpt-6.3-astra` starts Codex, and `juggler run` with no options starts Claude
Code. Antigravity also serves Claude models: `--provider agy --model claude-opus-5-5-high` sends
one there. Any other provider refuses a model it does not run: `--provider claude --model
gpt-6.3-astra` gives `gpt-6.3-astra does not run in Claude Code`.

Shares are worked out among one provider's accounts, and a `fallback_model` is used only when it
belongs to the same provider as the request.

## What an account reports

Each subscription has usage windows, reported as a percentage used and a reset time:

- the **5-hour window** (the session limit);
- the **weekly window** across all models;
- for some plans, a **weekly window per model family**, for example one for Opus.

Codex reports a 5-hour and a weekly window for the whole plan; a plan that has only one of them
reports only that one. Antigravity puts models in groups, and each group has its own weekly and
5-hour window: Gemini models in one, Claude and GPT models in another. juggler keeps those windows
per family, so a session for `gemini-4-neon-high` is judged by the Gemini group only. A session for
agy that names no model is judged as `gemini`.

The daemon reads these every `daemon.interval` seconds (three minutes by default). A request with
`--model claude-opus-5-5`, `--model opus` or `--model "Claude Opus 4"` is about the `opus` family;
juggler always works in families.

### Claude Code aliases

Every model alias Claude Code accepts routes as the family whose limits it spends:

| Alias                      | Family   | Why                                                      |
| -------------------------- | -------- | -------------------------------------------------------- |
| `opus`, `opus[1m]`         | `opus`   |                                                          |
| `sonnet`, `sonnet[1m]`     | `sonnet` |                                                          |
| `haiku`                    | `haiku`  |                                                          |
| `fable`                    | `fable`  |                                                          |
| `best`                     | `opus`   | the same model as `opus`                                 |
| `opusplan`, `opusplan[1m]` | `opus`   | runs Opus in plan mode, then Sonnet; Opus is the scarcer |
| `default`                  | `opus`   | the default model of every Claude subscription plan      |

`[models.opus] deny = true` also refuses `opusplan`, `best` and `default`, and the Opus window's
ceiling applies to them. An organisation can set a different default model; when it does, pass
the model itself instead of `default`.

### Families juggler does not know

A request for a family that juggler has no rule for (anything but `opus`, `sonnet`, `haiku` and
`fable`, and the families named in `[models.<family>]`) is refused, because no deny rule or model
ceiling could apply to it: `mythos is not a known model family; add [models.mythos] to route it`.
With `fallback_model` set, it falls back like a denied family. A model that names no family at all,
such as `claude-4`, is refused the same way (`claude-4 is not a model name`). An empty
`[models.mythos]` table is enough to route a new family.

### Which model a request is for

`juggler run` and `juggler pick` route for the model given with `--model`. Without it, they route
for `ANTHROPIC_MODEL` when that is set in the environment, the same order Claude Code uses, and say
so on stderr (`juggler: routing for opus from ANTHROPIC_MODEL`). With neither, the request is for
any model, and model ceilings and `deny` do not apply.

Routing cannot see two other ways of choosing a model:

- a `--model` in the command itself, as in `juggler run -- claude --model opus`. juggler prints a
  notice when the command has one; write `juggler run --model opus -- claude` instead.
- a `model` key in an account's `settings.json`. Claude Code uses it for a session that names no
  model, but juggler does not read it. Pass `--model` (or set `ANTHROPIC_MODEL`) when a model
  ceiling or `deny` should apply.

## Rate: how fast an account can still spend

For each account juggler works out a **rate**: the percent of its week it can still spend per hour
until the week resets, without crossing your ceiling.

```
rate = (weekly ceiling - weekly used) / hours until the weekly reset
```

The rate, not the percentage used, decides the share. An account that resets soon has allowance
that will be lost if nobody uses it, so it should take more of the work now.

**Example 1.** Two accounts, default ceilings (`max_weekly_pct = 100`):

| Account    | Weekly used | Resets in | Rate                       |
| ---------- | ----------- | --------- | -------------------------- |
| `work`     | 60%         | 40 h      | (100 - 60) / 40 = 1.0 %/h  |
| `personal` | 30%         | 100 h     | (100 - 30) / 100 = 0.7 %/h |

`work` is fuller, but it gets the larger share: 1.0 against 0.7, about 59% of new sessions.

Two details keep the arithmetic sane: a window whose reset time is unknown counts as resetting in
one hour, and a reset less than 15 minutes away counts as 15 minutes.

## Ceilings: when an account is closed

You choose ceilings in `[limits]`, or per account. An account that is **closed** gets no new
sessions until the reason goes away. It is closed when:

| Reason                                                 | Shown as                             |
| ------------------------------------------------------ | ------------------------------------ |
| it is disabled in the config                           | `disabled`                           |
| it has no login juggler can read                       | `no credentials`                     |
| its provider's command cannot start                    | `could not start codex`              |
| its stored login does not decode or cannot be read     | `login unreadable`                   |
| its sign-in expired, or the endpoint refused the login | `sign-in expired; run /login`        |
| a marker says it is limited (see below)                | `limited until <time>: <reason>`     |
| the account reports itself locked                      | `locked`                             |
| the 5-hour window is at `max_session_pct`, reset ahead | `5-hour at 96% (ceiling 95%)`        |
| an agy group's 5-hour window is at `max_session_pct`   | `gemini 5-hour at 96% (ceiling 95%)` |
| the week is at `max_weekly_pct`                        | `weekly at 100% (ceiling 100%)`      |
| the requested family's window is at its ceiling        | `opus weekly at 95% (ceiling 95%)`   |

A family's ceiling is `[models.<family>] max_pct` when set, otherwise `max_model_pct`.

A ceiling also lowers the rate before it closes anything. With `max_weekly_pct = 90` on
`personal`, Example 1 becomes `(90 - 30) / 100 = 0.6`: you keep a tenth of that week for yourself.

**Example 2.** The same accounts, a request for Opus, and both report an Opus window
(`max_model_pct = 95`):

| Account    | Opus used | Resets in | Opus rate              | Rate used               |
| ---------- | --------- | --------- | ---------------------- | ----------------------- |
| `work`     | 90%       | 40 h      | (95 - 90) / 40 = 0.125 | min(1.0, 0.125) = 0.125 |
| `personal` | 20%       | 100 h     | (95 - 20) / 100 = 0.75 | min(0.7, 0.75) = 0.7    |

Opus sessions now go mostly to `personal` (0.7 against 0.125), while sessions that do not ask for
a model are still split as in Example 1.

## Slowing down in a busy 5-hour window

At or above `slow_session_pct` (80% by default) of the 5-hour window, an account's rate is halved.
It stays usable, but new sessions lean towards accounts with room in their current window. In
Example 1, `personal` at 85% of its 5-hour window drops from 0.7 to 0.35. At `max_session_pct` it
closes until the window resets.

## Weight

`weight` in `[[accounts]]` multiplies the rate. `weight = 2` on `personal` turns 0.7 into 1.4.
Use it for a plan that is larger than the others. The result is the account's **share**, shown by
`juggler status` and `juggler pick`.

## Accounts juggler knows nothing about

A dead login is not a failed probe in this sense. When the sign-in has expired, or the endpoint
refuses a token that a session could not refresh, the account is closed (`sign-in expired; run
/login`), because every session started on it would fail. After `/login` it reopens at the next
daemon probe, or at once with `juggler status --refresh`. An access token that only lapsed while
the sign-in is still valid stays unknown: the next session or the keepalive refreshes it.

An account with no reading yet, a failed probe, or a reading older than `daemon.stale_after`
seconds is **unknown**. It is not skipped: it gets the average rate of the open accounts juggler
does know (1.0 when there are none), times its weight. With a third account `spare` and no reading,
Example 1 gives it (1.0 + 0.7) / 2 = 0.85.

An old reading still closes the account when it showed a window at its ceiling whose reset is
still ahead: usage only rises until a reset, so that window is still full. The 5-hour window, the
weekly window and the requested model's window all count; `status` then says, for example,
`weekly at 100% until 2026-11-30 09:00 (last reading 40m ago)`. This holds after a failed probe too,
for the last reading that succeeded. A reading that showed the account locked, or a full window
without a reset time, gives no end, so it leaves the account unknown.

A marker still closes an unknown account: a session that was turned away is better evidence than a
missing reading.

## Choosing among open accounts

Only accounts with a share above zero are candidates.

**Pins** come first. With

```toml
[routing.pins]
nightly = "work"
```

a session started with `--client nightly` uses `work` whenever `work` is open, and is routed
normally while it is closed. The reason reads `pinned for nightly`.

**`strategy = "ordered"`** takes the first open account in the order of `[[accounts]]`. Use it to
drain one plan before touching the next.

**`strategy = "balance"`** (the default) depends on whether the caller gave a client name.

- Without `--client`, the account with the highest share wins (`highest share`). In Example 1
  that is `work`, every time, until the readings change.
- With `--client`, juggler places the client by hashing its name to a point on a line split into
  one slice per account, as long as its share. In Example 1 the line is 1.7 long: `work` holds
  0 to 1.0 and `personal` 1.0 to 1.7. The name `review` lands at about 0.79, in `work`; the name
  `docs` lands at about 1.36, in `personal`. The reason reads `placed by client review`.

  The same client keeps landing on the same account while the shares are steady, which keeps a
  job's sessions on one login. Over many clients the split follows the shares, including names
  that differ only in a number or a letter, such as `worker-1` to `worker-9`. When shares move,
  clients near a boundary move with them: if `work` drops to 0.8, the line is 1.5 long. `review`
  lands at about 0.69 and stays in `work`, while `release`, at about 0.98 before, lands at about
  0.86, which is now `personal`'s slice.

Give each job, script or worker its own client name. Leave it out for one-off sessions.

## Fallback

```toml
[routing]
fallback_model = "sonnet"

[models.haiku]
deny = true
```

When the requested family is denied, or no account is open for it, juggler tries the fallback
model instead and says so:

- `--model haiku` resolves as Sonnet: `haiku is denied by config; fell back to sonnet, ...`.
- `--model opus` while every account's Opus window is at its ceiling resolves as Sonnet:
  `no account is open for opus; fell back to sonnet, ...`.
- A fallback in the same family as the request is ignored.

The fallback cannot get around a full week: the weekly window covers every model, so if no account
has week left, the fallback finds none either.

## When nothing is open

`juggler pick` and `juggler run` exit with code 3 and print each account's verdict on stderr, for
example:

```
juggler: no account is open for opus, and for the fallback sonnet: no account is open for sonnet
  work      weekly at 100% (ceiling 100%)
  personal  limited until 2026-03-14 15:01: You've hit your weekly limit
```

`juggler run --wait` instead re-reads the state every minute and starts the session as soon as an
account opens.

## Markers

The usage endpoint can lag, and a session can be turned away before a reading shows it. A
**marker** records that first-hand: account X is limited (for one family or for every model) until
a given time.

```sh
juggler limited personal --message "You've hit your session limit · resets 3pm (Europe/Paris)"
juggler limited work --model opus --for 2h
```

- A reset time stated in the message is honoured: the marker ends one minute after it. Times with
  a date are trusted up to eight days ahead; a bare time such as `resets 3pm` only within six
  hours, one 5-hour window. Without a usable stated reset the marker lasts `--for` (one hour by
  default).
- Without `--model` the marker covers every model.
- `juggler classify <log>` reads a finished session's log and prints `limit <line>` when it ended
  on a usage-limit message, which is the line to pass as `--message`.
  [examples/fleet-loop.sh](../examples/fleet-loop.sh) wires the two together.

The daemon clears markers when the readings disagree with them:

- A marker without a stated reset clears once a reading taken at least 10 minutes after it shows
  the account open for that family.
- A marker with a stated reset holds until then, with one exception per reset: when the stated
  reset was more than six hours away and a reading at least 30 minutes after the marker shows the
  week (and the family's window) under 90%, it clears early and logs an event.

`juggler events` shows markers being set and cleared.
