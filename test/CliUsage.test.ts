import { readFileSync } from "node:fs"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { DateTime, Effect, FileSystem, Path } from "effect"
import {
  Account,
  Ceilings,
  DEFAULT_DIR,
  ProbeFailed,
  type Reading,
  Usage,
  UsageWindow,
} from "#domain/Domain.ts"
import type { Provider } from "#domain/Provider.ts"
import { codexReading, codexUsage, parseAgy, probeAgy, probeCodex } from "#services/CliUsage.ts"

const HOME = "/home/someone"
const AT = 1_800_000_000_000
const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8")
const iso = (text: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(text))

const account = (provider: Provider, dir: string) =>
  new Account({ name: "x", provider, dir, weight: 1, enabled: true, ceilings: Ceilings.defaults })

const usageOf = (reading: Reading | null) => {
  assert.instanceOf(reading, Usage)
  return reading
}

const failureOf = (reading: Reading | null) => {
  assert.instanceOf(reading, ProbeFailed)
  return { reason: reading.reason, detail: reading.detail }
}

const reply = (body: object) => JSON.stringify({ id: 2, ...body })
const limits = (body: object) => reply({ result: { rateLimits: body } })

describe("codex rate limits", () => {
  it("reads the plan's 5-hour and weekly windows and ignores per-model buckets", () => {
    const usage = usageOf(codexReading(reply({ result: JSON.parse(fixture("codex-rate-limits.json")) }), AT))
    assert.deepStrictEqual(usage.session, new UsageWindow({ pct: 37, resetsAt: 1_800_003_600_000 }))
    assert.deepStrictEqual(usage.weekly, new UsageWindow({ pct: 62.5, resetsAt: 1_800_172_800_000 }))
    assert.deepStrictEqual(usage.models, {})
    assert.isFalse(usage.locked)
  })

  it("places a window by its length, whichever slot it arrives in", () => {
    const usage = usageOf(
      codexReading(limits({ primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: null } }), AT),
    )
    assert.strictEqual(usage.session, null)
    assert.deepStrictEqual(usage.weekly, new UsageWindow({ pct: 100, resetsAt: null }))
  })

  it("takes primary as 5-hour and secondary as weekly when no length is given", () => {
    const usage = usageOf(
      codexReading(limits({ primary: { usedPercent: 5 }, secondary: { usedPercent: 50 } }), AT),
    )
    assert.strictEqual(usage.session?.pct, 5)
    assert.strictEqual(usage.weekly?.pct, 50)
  })

  it("locks an account the backend refuses while every window has room", () => {
    const open = { primary: { usedPercent: 20, windowDurationMins: 10080 } }
    assert.isTrue(codexUsage({ ordinaryUsageAllowed: false, rateLimits: open }, AT).locked)
    // A full window already closes the account, and keeps it closed while the reading is stale.
    const full = { primary: { usedPercent: 100, windowDurationMins: 10080 } }
    assert.isFalse(codexUsage({ ordinaryUsageAllowed: false, rateLimits: full }, AT).locked)
  })

  it("maps a missing login to signed_out and other errors to http_error", () => {
    const signedOut = { code: -32600, message: "codex account authentication required to read rate limits" }
    assert.deepStrictEqual(failureOf(codexReading(reply({ error: signedOut }), AT)), {
      reason: "signed_out",
      detail: "not signed in",
    })
    assert.deepStrictEqual(failureOf(codexReading(reply({ error: { code: -32603, message: "boom" } }), AT)), {
      reason: "http_error",
      detail: "codex error -32603",
    })
    assert.strictEqual(
      failureOf(codexReading(reply({ result: { rateLimits: 3 } }), AT)).reason,
      "bad_response",
    )
  })

  it("reads an error reply without a message as an error, not as no answer", () => {
    assert.deepStrictEqual(failureOf(codexReading(reply({ error: { code: -32603 } }), AT)), {
      reason: "http_error",
      detail: "codex error -32603",
    })
  })

  it("skips notifications, other replies and lines that are not JSON", () => {
    assert.isNull(codexReading('{"method":"account/updated","params":{}}', AT))
    assert.isNull(codexReading('{"id":1,"result":{}}', AT))
    assert.isNull(codexReading("WARNING: something", AT))
  })
})

const group = (name: string, buckets: ReadonlyArray<object>) => ({ name, description: null, buckets })

describe("agy usage", () => {
  it("keeps each group's windows under every model family in it", () => {
    const usage = usageOf(parseAgy(fixture("agy-usage.json"), "", AT))
    const gemini = new UsageWindow({ pct: 75, resetsAt: iso("2027-01-15T08:00:00Z") })
    const fullRoom = new UsageWindow({ pct: 0, resetsAt: null })
    assert.strictEqual(usage.session, null)
    assert.strictEqual(usage.weekly, null)
    assert.deepStrictEqual(usage.models, { gemini, opus: fullRoom, sonnet: fullRoom })
    assert.deepStrictEqual(usage.sessions, {
      gemini: new UsageWindow({ pct: 10, resetsAt: iso("2027-01-12T10:00:00Z") }),
      opus: fullRoom,
      sonnet: fullRoom,
    })
  })

  it("reads the sign-in sentence on stderr as signed_out and anything else as bad_response", () => {
    const text = "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n"
    assert.strictEqual(failureOf(parseAgy("", text, AT)).reason, "signed_out")
    assert.strictEqual(failureOf(parseAgy('{"status":"SUCCESS"}', "", AT)).reason, "bad_response")
  })

  it("reads a missing fraction as none left, and keeps the fuller window of a family in two groups", () => {
    const output = JSON.stringify({
      command: {
        data: {
          groups: [
            group("Gemini Models", [{ window: "weekly" }, { window: "5h", remaining_fraction: 0.5 }]),
            group("Gemini Pro", [{ window: "5h", remaining_fraction: 0.2 }]),
          ],
        },
      },
    })
    const usage = usageOf(parseAgy(output, "", AT))
    assert.strictEqual(usage.models["gemini"]?.pct, 100)
    assert.strictEqual(usage.sessions?.["gemini"]?.pct, 80)
  })
})

const script = Effect.fnUntraced(function* (dir: string, name: string, body: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(dir, name)
  yield* fs.writeFileString(file, `#!/usr/bin/env bash\n${body}`)
  yield* fs.chmod(file, 0o755)
  return file
})

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("probing through the CLI", () => {
  it.effect(
    "codex: keeps stdin open until the answer, then stops the server",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-codex-" })
        const answer = limits({ primary: { usedPercent: 12, windowDurationMins: 300 } })
        // Like codex app-server, it drops a request that is still queued when stdin closes. A timed-out
        // read has status above 128, except in bash 3.2 (macOS), where only the time waited tells.
        const codex = yield* script(
          dir,
          "codex",
          [
            `echo "$$ $1 \${CODEX_HOME-unset}" > '${dir}/seen'`,
            "while IFS= read -r line; do",
            `  case $line in *'"id":2'*) start=$SECONDS; read -r -t 3 _; s=$?; [ $s -gt 128 ] || [ $((SECONDS - start)) -ge 2 ] || exit 0; echo '{"method":"note"}'; echo '${answer}'; exec sleep 60;; esac`,
            "done",
            "",
          ].join("\n"),
        )
        const reading = yield* probeCodex(account("codex", path.join(dir, "home")), codex, HOME, AT)
        assert.strictEqual(usageOf(reading).session?.pct, 12)
        const [pid = "", argument, home] = (yield* fs.readFileString(path.join(dir, "seen")))
          .trim()
          .split(" ")
        assert.deepStrictEqual([argument, home], ["app-server", path.join(dir, "home")])
        assert.isFalse(alive(Number(pid)))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.effect("codex: leaves CODEX_HOME unset for the default account", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-codex-" })
      const codex = yield* script(
        dir,
        "codex",
        `echo "\${CODEX_HOME-unset}" > '${dir}/seen'\necho '${reply({ error: { message: "authentication required" } })}'\n`,
      )
      const reading = yield* probeCodex(account("codex", DEFAULT_DIR), codex, HOME, AT)
      assert.strictEqual(failureOf(reading).reason, "signed_out")
      assert.strictEqual((yield* fs.readFileString(path.join(dir, "seen"))).trim(), "unset")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("agy: runs usage --json with the account's HOME", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-agy-" })
      yield* fs.writeFileString(path.join(dir, "out.json"), fixture("agy-usage.json"))
      const agy = yield* script(dir, "agy", `echo "$* $HOME" > '${dir}/seen'\ncat '${dir}/out.json'\n`)
      const reading = yield* probeAgy(account("agy", path.join(dir, "home")), agy, HOME, AT)
      assert.strictEqual(usageOf(reading).models["gemini"]?.pct, 75)
      assert.strictEqual(
        (yield* fs.readFileString(path.join(dir, "seen"))).trim(),
        `usage --json ${path.join(dir, "home")}`,
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("agy: reads the sign-in sentence it prints on stderr before exiting with 1", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-agy-" })
      const agy = yield* script(
        dir,
        "agy",
        `echo "$HOME" > '${dir}/seen'\necho 'Error: Please sign in to view account usage.' >&2\nexit 1\n`,
      )
      const reading = yield* probeAgy(account("agy", DEFAULT_DIR), agy, HOME, AT)
      assert.strictEqual(failureOf(reading).reason, "signed_out")
      assert.strictEqual((yield* fs.readFileString(`${dir}/seen`)).trim(), HOME)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect(
    "codex: kills a server that ignores SIGTERM",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-codex-" })
        const answer = limits({ primary: { usedPercent: 12, windowDurationMins: 300 } })
        const codex = yield* script(
          dir,
          "codex",
          `trap '' TERM\necho $$ > '${dir}/pid'\necho '${answer}'\nexec sleep 60\n`,
        )
        const reading = yield* probeCodex(account("codex", DEFAULT_DIR), codex, HOME, AT)
        assert.strictEqual(usageOf(reading).session?.pct, 12)
        assert.isFalse(alive(Number((yield* fs.readFileString(`${dir}/pid`)).trim())))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )

  it.effect("a CLI that cannot start makes the account unavailable", () =>
    Effect.gen(function* () {
      for (const probe of [probeCodex, probeAgy]) {
        const reading = yield* probe(account("codex", DEFAULT_DIR), "/nonexistent/cli", HOME, AT)
        assert.deepStrictEqual(failureOf(reading), {
          reason: "unavailable",
          detail: "could not start /nonexistent/cli",
        })
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
