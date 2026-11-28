# Maintaining juggler

## Release

1. Set the same version in `package.json` and `plugin/.claude-plugin/plugin.json`. Check the
   plugin with `claude plugin validate .claude-plugin/marketplace.json` and
   `claude plugin validate --strict plugin`.
2. In `CHANGELOG.md`, rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD`, start a new empty
   `## [Unreleased]` above it, and update the reference links at the bottom.
3. Merge, then push the tag `vX.Y.Z` from `main`. A tag with a `-` (`v0.2.0-rc.1`) creates a GitHub
   prerelease.
4. Approve the `release` environment when the workflow waits for it. Before that, the workflow
   checks that the tag is on `main`, the versions and the changelog section, runs the checks, packs
   the npm tarball, and builds and runs the four binaries on their own platforms. After approval it
   attests the binaries and the tarball and creates the GitHub release with all of them.
5. Publish the tarball from the release to npm, which asks for your two-factor approval:

   ```sh
   version=X.Y.Z
   curl -fsSLO "https://github.com/rollhome/juggler/releases/download/v$version/rollhome-juggler-$version.tgz"
   gh attestation verify "rollhome-juggler-$version.tgz" --repo rollhome/juggler
   npm publish "./rollhome-juggler-$version.tgz"
   ```

   For a prerelease, add `--tag next` to `npm publish`.
