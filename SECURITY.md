# Security policy

## Report a vulnerability

Use "Report a vulnerability" on the Security tab of this repository. The report stays private until a fix is released. Please include the version, the configuration and the smallest page or app that shows the problem.

You get an answer within five working days. Once a report is confirmed, the aim is to release a fix within 30 days, or within seven days if the problem is already being exploited. The advisory names you unless you prefer otherwise.

Only the latest minor version receives fixes.

These count as vulnerabilities:

- A page or app under test runs code on the computer, reads its files or gets a request past the safety policy.
- A tested page, a scenario file or a cloned repository loosens the policy or authorises a host.
- A secret ends up in a report, a log or the output of an MCP tool.
- Text from a page escapes its marked block in the output of an MCP tool.
- Something leaves the sandbox network without `--allow-host`.

A destructive control that CoreSweep did not recognise is a bug worth reporting too. The policy reads labels and requests, so it can miss one. That is why CoreSweep should only test disposable environments.

## Check what you installed

```sh
npm audit signatures                                   # registry signature and provenance
gh attestation verify coresweep-<version>.tgz --repo coreworkstr-art/coresweep \
  --signer-workflow coreworkstr-art/coresweep/.github/workflows/build.yml
gh attestation verify coresweep-<version>.tgz --repo coreworkstr-art/coresweep \
  --predicate-type https://cyclonedx.org/bom           # list of the packages inside
npx coresweep verify                                   # installed files against the release manifest
```

The first three prove where the package came from. `coresweep verify` only detects changes made after installation, and the same comparison runs before every test. Someone who can replace the files can replace the check as well.

The package contains a lock file with the hash of every dependency, so you get the versions that were tested. The runner image and Appium are installed from lock files too.

## Design

The [threat model](docs/threat-model.md) lists what CoreSweep protects, how, and what it does not protect against.
