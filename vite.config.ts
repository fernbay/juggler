import { defineConfig } from "vite-plus"

export default defineConfig({
  lint: {
    plugins: ["typescript", "unicorn", "oxc", "import", "vitest"],
    categories: { correctness: "error", suspicious: "warn", perf: "warn" },
    options: { typeAware: true, typeCheck: true },
    rules: {
      "no-console": "error",
      "typescript/consistent-type-imports": "error",
      "typescript/no-non-null-assertion": "error",
      "typescript/no-deprecated": "error",
      // `return yield* new SomeError()` ends an Effect generator early, which this rule misreads.
      "typescript/consistent-return": "off",
      // Schema classes are rebuilt from a copy of their fields: `new StateFile({ ...state, ... })`.
      "typescript/no-misused-spread": "off",
      "import/no-cycle": "error",
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { regex: "^\\.{1,2}/", message: "Import through the # alias, for example #domain/Errors.ts." },
          ],
        },
      ],
    },
    ignorePatterns: ["dist/**"],
    overrides: [{ files: ["test/**"], rules: { "no-console": "off" } }],
  },
  fmt: {
    semi: false,
    printWidth: 110,
    ignorePatterns: ["dist/**", "pnpm-lock.yaml", "CHANGELOG.md"],
  },
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
  },
  pack: {
    entry: { juggler: "src/bin.ts" },
    minify: true,
    fixedExtension: false,
    outputOptions: { codeSplitting: false },
    banner: { js: "#!/usr/bin/env node" },
    deps: { onlyBundle: ["effect", "@effect/platform-node", "@effect/platform-node-shared", "smol-toml"] },
  },
  staged: {
    "*.{ts,json,md,yaml,yml}": "vp check --fix",
  },
})
