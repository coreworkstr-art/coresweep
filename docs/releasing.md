# Releasing

## Versions

CoreSweep follows semantic versioning. Before 1.0.0 a minor version may contain breaking changes, which the changelog lists first. These count as breaking:

- removed or renamed commands, options, configuration keys, scenario steps and MCP tools
- a changed meaning of an exit code or a ledger status
- a report that existing readers can no longer parse, which also raises `schemaVersion`
- a newer minimum version of Node.js

New checks and new words in the safety policy can change the result of a run. They appear in minor versions.

## Repository settings

Set these once. The workflows rely on them.

- A rule for `main`: no deletion, no force push, a linear history, and only commits on which `check`, `sandbox`, `android`, `codeql` and the Linux and Windows jobs of `test` have passed. The macOS job is not required, because GitHub sometimes has no macOS runner for hours.
- Rules for `v*` tags: only admins create them, and nobody moves or deletes them
- Immutable releases, private vulnerability reporting, secret scanning and push protection switched on
- Actions limited to those of GitHub and the two others that the workflows use, all pinned by commit
- Workflow runs of outside contributors wait for approval
- Squash merges only

CoreSweep is only released on GitHub. The plugin, the editor settings, the action and the README name the file of one version.

## Publish a version

1. Update the version in `package.json`, `npm-shrinkwrap.json`, the plugin manifest, the README and the skill, and write the changelog.
2. Run `npm test` and `npm run acceptance -- --docker --repeat 5`. Run the Android tests if anything under `src/mobile` or `tools` changed.
3. Merge, wait for the nightly run to pass, then tag the commit: `git tag -s v1.2.3 && git push origin v1.2.3`.
4. The workflow builds and attests the package and creates the release. Install the published version in an empty project and check it as [SECURITY.md](../SECURITY.md) describes.

## Take a version back

A published release cannot be changed, and removing it breaks the people who use it.

1. Mark the last good version as the latest release: `gh release edit v1.2.2 --latest`.
2. Explain the problem at the top of the notes of the bad version.
3. Fix it in a new patch version.

If the package itself was tampered with, delete the release and check the attestations to find out which workflow run built the package.

## Handle a vulnerability

1. Confirm the report in a private advisory and thank the reporter within five working days.
2. Reproduce it with a test that fails.
3. Fix it in the private fork of the advisory. Look for the same mistake elsewhere.
4. Release a patch version, publish the advisory with a CVE and deprecate the affected versions.
5. Add the threat or the limit to the [threat model](threat-model.md).
