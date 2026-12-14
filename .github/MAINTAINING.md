# Maintaining juggler

## Release

1. Set the version in `package.json`.
2. In `CHANGELOG.md`, rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD`, start a new empty
   `## [Unreleased]` above it, and update the reference links at the bottom.
3. Merge, then push the tag `vX.Y.Z` from `main`. A tag with a `-` (`v0.2.0-rc.1`) creates a GitHub
   prerelease.
4. Approve the `release` environment when the workflow waits for it. Before that, the workflow
   checks that the tag is on `main`, the version and the changelog section, runs the checks, packs
   the npm tarball, and builds and runs the four binaries on their own platforms. After approval it
   attests the binaries and the tarball and creates the GitHub release with all of them.
5. Publish the tarball from the release to npm, which asks for your two-factor approval. Each check
   is chained to `npm publish`, so a failed check publishes nothing:

   ```sh
   version=X.Y.Z
   curl -fsSLO "https://github.com/fernbay/juggler/releases/download/v$version/fernbay-juggler-$version.tgz"
   gh attestation verify "fernbay-juggler-$version.tgz" --repo fernbay/juggler &&
     npm publish "./fernbay-juggler-$version.tgz"
   ```

   `gh attestation` needs gh 2.49 or later. Ubuntu's packaged gh 2.45 lacks it; the gh from
   GitHub's own apt repository (cli.github.com) has it. Where that is not possible, check the
   tarball against the release's `SHA256SUMS` instead. That catches a damaged download, but not a
   release whose files were replaced, because both files come from the same release:

   ```sh
   version=X.Y.Z
   gh release download "v$version" --repo fernbay/juggler --clobber \
     --pattern "fernbay-juggler-$version.tgz" --pattern SHA256SUMS
   grep " fernbay-juggler-$version.tgz\$" SHA256SUMS | sha256sum -c - &&
     npm publish "./fernbay-juggler-$version.tgz"
   ```

   Releases up to 0.2.1 do not list the tarball in `SHA256SUMS`, so for them this check fails.

   For a prerelease, add `--tag next` to `npm publish`.
