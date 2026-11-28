# Maintaining juggler

## Release

1. Set the same version in `package.json` and `plugin/.claude-plugin/plugin.json`, and set the plugin's
   `source.ref` in `.claude-plugin/marketplace.json` to the tag `vX.Y.Z`. The marketplace serves
   the plugin from that tag, so it matches the CLI that npm installs. Check both manifests with
   `claude plugin validate .claude-plugin/marketplace.json` and `claude plugin validate --strict plugin`. For a prerelease, leave `source.ref`
   on the latest stable tag.
2. In `CHANGELOG.md`, rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD`, start a new empty
   `## [Unreleased]` above it, and update the reference links at the bottom.
3. Merge, then push the tag `vX.Y.Z` from `main`. A tag with a `-` (`v0.2.0-rc.1`) publishes to the
   npm `next` dist-tag and a GitHub prerelease. Until the tag exists, the marketplace points at a
   ref that is missing, so push it right after the merge.
4. Approve the `release` environment when the workflow waits for it. Before that, the workflow
   checks that the tag is on `main`, the versions, the marketplace ref and the changelog section,
   runs the checks, and builds and runs the four binaries on their own platforms. After approval it
   attests the binaries, publishes to npm with provenance and creates the GitHub release.

If the workflow fails after npm accepted the version, re-run the failed job: it skips a version
that is already on npm and creates the release.
