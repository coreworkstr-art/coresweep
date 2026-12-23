# Threat model

CoreSweep presses buttons it has never seen, in an app that may contain hostile content, often on behalf of a language model. Each of those three facts brings its own risks.

## What is protected

- The developer's computer, files and credentials
- Data and accounts in the app under test
- Systems the app talks to
- The assistant that reads the results
- The truth of the report

## Threats and controls

| Threat | Control | Test |
| --- | --- | --- |
| A sweep deletes data, buys something or sends messages | Two independent checks. The first reads labels, links, identifiers and context in several languages before a click. The second judges every state-changing request, including GraphQL and WebSocket messages, and aborts it. | `test/unit/policy.test.ts`, `targets.test.ts`, traps in `fixtures/web` |
| A sweep hits a production system | Only this computer is allowed by default. Other hosts need a person at a terminal, and the list is stored outside the project. | `test/e2e/interfaces.test.ts` |
| A cloned repository brings its own permissions | Host permissions are never read from the project. Unknown configuration keys are errors. Output and session files must stay in the project, links included. Mobile runs only clear the app they installed and never choose a phone on their own. | `test/unit/modules.test.ts` |
| Page text gives orders to the assistant | MCP results wrap page text in a block with a random marker. The server and the skill tell the assistant to treat it as data. No tool can change the policy. | `test/e2e/interfaces.test.ts` |
| The assistant loosens the policy to get further | The MCP server reads the configuration once at start. Blocked controls are reported with the instruction to ask the user. | `test/e2e/interfaces.test.ts` |
| Secrets leak through reports | Values are redacted before they are written: known token formats, sensitive fields and every value that came from `CORESWEEP_` variables. | `test/unit/core.test.ts`, planted secrets in `fixtures/web` |
| A scenario in a pull request reads CI secrets | Scenarios can only read variables that start with `CORESWEEP_`. | `test/unit/modules.test.ts` |
| Page text attacks the reader of a report | HTML is escaped and carries a content security policy. Markdown is escaped and cannot mention people. Terminal control characters are removed. | `test/unit/modules.test.ts` |
| The app under test attacks the computer or the network | `coresweep sandbox` runs app and browser in containers on a network without a route out. No capabilities, read-only root, unprivileged user, resource limits. | `test/e2e/sandbox.test.ts` |
| A native app sends requests that nobody can judge | The Android emulator is offline by default. With the network on, controls with an unclear effect are blocked. | `test/e2e/android.test.ts` |
| A dependency or release is tampered with | Exact versions with a lockfile, install scripts disabled in CI, actions pinned by commit, release attestations, npm provenance. | `.github/workflows` |
| Installed files are changed later | `coresweep verify` compares every file and the MCP tool definitions with the release manifest. | `test/e2e/interfaces.test.ts` |
| A report is edited | Records are linked by a SHA-256 chain. | `test/unit/core.test.ts` |

## Limits

- Forms with an email field and a neutral button such as "Save" are submitted. An app that answers with an email would send it to a made-up address, so connect test instances to a fake mail server.
- The policy recognises words and requests. A button labelled "Continue" that deletes data with a harmless-looking request to a harmless-looking address will not be stopped. Use disposable environments.
- The policy judges a control again by name before it is touched, in case the page changed. Among several controls with the same name, position decides. If a page reorders two "OK" buttons between two visits, the wrong one can be pressed. On the web the request check still applies.
- Browsers follow redirects without asking the request check again. A harmless address that redirects to a harmful one is only caught by its label.
- The assistant may have other tools, such as a shell. CoreSweep cannot stop it from editing the configuration file. The change shows up in version control.
- `coresweep verify` and the hash chain are self-checks. They detect accidents and careless edits. An attacker with write access can recompute both. Attestations are the protection against that.
- The source is open, and JavaScript can always be read. Hiding it would add no protection and would make audits harder. Nothing in CoreSweep relies on secrecy.
- `coresweep run` uses a local browser. The browser sandbox is then the only barrier between a hostile app and the computer. Use `coresweep sandbox` for code you do not trust.
- Containers share the kernel of their host or virtual machine. They are not a barrier against kernel exploits.
- Building an app image runs that project's Dockerfile with normal build network access. The isolation begins when the app starts.
- The iOS simulator shares the network of the Mac and is not isolated.
