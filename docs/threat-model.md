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
| A sweep deletes data, buys something or sends messages | Two independent checks. The first reads labels, links, identifiers and context in more than 25 languages before a click. A label in a script it cannot read counts as unclear. The label is read again right before each click, key press or choice, also in scenarios, and the element that was read is the one that is used. What is visible on a button counts as well as its name for screen readers. The second judges every state-changing request, including GraphQL and WebSocket messages and those of web workers, and aborts the ones that look destructive. A GET whose address says "delete" or "log out" is aborted too. So are requests whose body cannot be read. After a click with an unclear effect, all state-changing requests stay blocked until CoreSweep itself has loaded another page and the old one is gone. | `test/unit/policy.test.ts`, `audit.test.ts`, `hardening.test.ts`, `test/e2e/audit.test.ts`, `targets.test.ts`, traps in `fixtures/web` |
| A sweep hits a production system | Only this computer is allowed by default. Other hosts need a person at a terminal, and the list is stored outside the project. | `test/e2e/interfaces.test.ts` |
| A cloned repository brings its own permissions | Host permissions are never read from the project. Settings that loosen the policy only work after a person approved exactly these settings for this app and this directory, and the approval is stored outside the project. For a mobile app that means the path of its file, see the limits below. Unknown configuration keys are errors. CoreSweep refuses to read or write project files through links that leave the project. Mobile runs only clear the app they installed and never choose a phone on their own. | `test/unit/hardening.test.ts`, `audit-launch.test.ts`, `modules.test.ts` |
| A cloned repository runs its own program | Docker, Appium and the Android tools are looked up outside the project and started outside it, with an environment that holds no secrets. Docker also gets its own settings, and the one command that starts the runner gets the `CORESWEEP_` values that scenarios need. Directories of the project and every `node_modules/.bin` are taken out of `PATH`, because libraries start helpers by name too. Appium gets a configuration file of its own and a private port. A server that is already running is only used if a person names it in `CORESWEEP_APPIUM_SERVER`. | `test/unit/audit-launch.test.ts`, `test/e2e/interfaces.test.ts` |
| Page text gives orders to the assistant | MCP results wrap page text in a block with a random marker, error messages that can quote the page included. The server and the skill tell the assistant to treat it as data. No tool can change the policy. | `test/e2e/interfaces.test.ts` |
| The assistant loosens the policy to get further | The MCP server reads the configuration once at start. Blocked controls are reported with the instruction to ask the user. | `test/e2e/interfaces.test.ts` |
| Secrets leak through reports | Values are redacted before they are written: known token formats, sensitive fields and every value that came from `CORESWEEP_` variables. Values are also recognised when they are encoded for a URL, JSON or HTML. Screenshots cover input fields, lists and rich text, in frames too. | `test/unit/core.test.ts`, `audit.test.ts`, `hardening.test.ts`, planted secrets in `fixtures/web` |
| A scenario in a pull request reads CI secrets | Scenarios can only read variables that start with `CORESWEEP_`. | `test/unit/modules.test.ts` |
| Page text attacks the reader of a report | HTML is escaped and carries a content security policy. Markdown is escaped and cannot mention people. Terminal control characters are removed. | `test/unit/modules.test.ts` |
| The app under test attacks the computer or the network | `coresweep sandbox` runs app and browser in containers on a network without a route out. The browser container has no capabilities, a read-only root and an unprivileged user. The app container keeps the three capabilities that common images need to drop their own privileges, and its root is writable. Both have resource limits and cannot gain privileges. `coresweep run` starts Chromium with its own sandbox switched on. | `test/e2e/sandbox.test.ts` |
| A native app sends requests that nobody can judge | The Android emulator is offline by default, and a scenario cannot change that. With the network on, controls with an unclear effect are blocked, and so are neutral ones such as "Save". If a scenario uses one while it has cut the connection, the connection stays cut. The data of the app is cleared before the device goes online again, so that nothing in its queue is sent. Work that it has handed to another app or to the download service of the system is not covered. The iOS simulator always counts as connected. Controls of other apps are left alone. | `test/unit/audit-mobile.test.ts`, `test/e2e/android.test.ts` |
| A run looks complete although something was left out | Screens, scenarios and controls that were not tested are listed, and the run ends as incomplete. A page that hangs or crashes cannot hold a run up or count as an empty page. A scenario confirms a control only if it used it and then checked the result. | `test/e2e/audit.test.ts`, `test/unit/core.test.ts` |
| A checkout brings a forged report into CI | The GitHub action publishes and signs only the directories that its own run has made. | `test/unit/action.test.ts` |
| A dependency or release is tampered with | Every dependency is fixed by hash, for users as well as in CI. Base images are pinned by digest and actions by commit. Install scripts are disabled, except for the iOS driver. Releases carry attestations, npm provenance and a list of components. | `test/unit/hardening.test.ts`, `.github/workflows` |
| Installed files are changed later | `coresweep verify` compares every file and the MCP tool definitions with the release manifest. Commands that operate an app compare the files first and refuse to start when they differ. | `test/e2e/interfaces.test.ts` |
| A report is edited | Records are linked by a SHA-256 chain. | `test/unit/core.test.ts` |

## Limits

- Forms with an email field and a neutral button such as "Save" are submitted. An app that answers with an email would send it to a made-up address, so connect test instances to a fake mail server.
- The policy recognises words and requests. A button labelled "Continue" that deletes data with a harmless-looking request to a harmless-looking address will not be stopped. Use disposable environments.
- The policy judges a control again by name before it is touched, in case the page changed. Among several controls with the same name, position decides. If a page reorders two "OK" buttons between two visits, the wrong one can be pressed. On the web the request check still applies.
- Browsers follow redirects without asking the request check again. This includes redirects that repeat a POST at another address, also on another host. Only the label check can catch that. In the sandbox such a request finds no route out.
- Shared workers, WebTransport and WebSocketStream are switched off in the tested page, because their traffic cannot be judged. The report says so when a page asks for one. WebRTC data channels are not covered.
- Chromium does not show CoreSweep what a page sends while it is being closed. Such requests are not sent at all, and the report says so when a page tried. Firefox and WebKit show them, and they are judged like all others. When CoreSweep closes a page of its own at the end of a step, it stops everything that this page still wants to write.
- The restrictions for workers and for closing pages are applied inside the page, before its first script. They hold for ordinary apps. A page that is written to get around them may find a way, so use `coresweep sandbox` for apps you do not trust.
- An error that a page throws some time after it has come to rest can fall between two looks at the page and be missing in the report.
- The approval of a mobile app is for its path. If a pull request replaces the file, the approval still holds. Do not approve looser settings for an app file that others can change.
- WebKit does not always show CoreSweep the body of a request, and Chromium hides streamed ones without a trace. In WebKit a POST without a visible body is therefore blocked, even if it really has none.
- `npx coresweep` prefers a copy that the project has installed. In a project you do not trust, that copy may be anything. npm and npx also read the `.npmrc` of the project, which can load code before CoreSweep starts. Install CoreSweep globally there and start it as `coresweep`.
- The assistant may have other tools, such as a shell. It can edit the configuration file, but a looser policy then waits for a person's approval. An assistant with full access to your account could forge that approval, just as it could delete your files directly.
- The word lists cover many languages, but not all. A label in Estonian or Swahili uses Latin letters and is treated like an unknown English word. Add the words of your app to `policy.dangerWords`.
- A secret that the app shows in another form, such as Base64 or reversed, is not recognised.
- Screenshots cover input fields, and on the web also elements marked `data-sensitive`. Other text on the screen stays visible. Use test data, and remember that CI artifacts of a public repository are public.
- `coresweep verify` and the hash chain are self-checks. They detect accidents and careless edits. An attacker with write access can recompute both. Attestations are the protection against that.
- The source is open, and JavaScript can always be read. Hiding it would add no protection and would make audits harder. Nothing in CoreSweep relies on secrecy.
- `coresweep run` uses a local browser. The browser sandbox is then the only barrier between a hostile app and the computer. Some Linux systems do not let Chromium start with its sandbox. CoreSweep then starts it without one and says so in the report. Use `coresweep sandbox` for code you do not trust.
- Docker does not get cloud variables such as `AWS_PROFILE`. If a private image needs them, pull it with `docker pull` first.
- Containers share the kernel of their host or virtual machine. They are not a barrier against kernel exploits.
- Building an app image runs that project's Dockerfile with normal build network access. The isolation begins when the app starts.
- The iOS simulator shares the network of the Mac and is not isolated.
