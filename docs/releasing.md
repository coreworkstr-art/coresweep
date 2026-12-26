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

- Branch protection for `main`: pull requests only, with the jobs `check`, `test`, `sandbox` and `codeql` required
- A tag rule that lets only maintainers create `v*` tags
- Immutable releases and private vulnerability reporting switched on
- An environment `npm` with a required reviewer
- On npmjs.com, a trusted publisher for `release.yml` and the environment `npm`. Token publishing is switched off.

The first version has to be published by hand, because npm only accepts a trusted publisher for a package that exists. Publish the file from the GitHub release with two-factor authentication: `npm publish ./coresweep-0.1.0.tgz --access public`. Then add the trusted publisher, set the repository variable `NPM_PUBLISH` to `true`, and change the quick start in the README to `npm install --save-dev coresweep`. Until that variable is set, a tag only creates a GitHub release.

## Publish a version

1. Update the version in `package.json`, `npm-shrinkwrap.json` and the plugin manifests, and write the changelog.
2. Run `npm test` and `npm run acceptance -- --docker --repeat 5`. Run the Android tests if anything under `src/mobile` or `tools` changed.
3. Merge, wait for the nightly run to pass, then tag the commit: `git tag -s v1.2.3 && git push origin v1.2.3`.
4. Approve the deployment to the environment `npm`.
5. Install the published version in an empty project and check it as [SECURITY.md](../SECURITY.md) describes.

## Take a version back

Published versions stay available, because removing one breaks the people who use it.

1. Point `latest` at the last good version: `npm dist-tag add coresweep@1.2.2 latest`.
2. Explain the problem: `npm deprecate coresweep@1.2.3 "Use 1.2.4, see the changelog"`.
3. Fix it in a new patch version.

If the package itself was tampered with, contact npm support at once. Remove the trusted publisher and check the attestations to find out which workflow run built the package.

## Handle a vulnerability

1. Confirm the report in a private advisory and thank the reporter within five working days.
2. Reproduce it with a test that fails.
3. Fix it in the private fork of the advisory. Look for the same mistake elsewhere.
4. Release a patch version, publish the advisory with a CVE and deprecate the affected versions.
5. Add the threat or the limit to the [threat model](threat-model.md).
