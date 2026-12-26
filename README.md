<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cover-dark.svg">
  <img alt="CoreSweep. Test every control. Know what was missed. Each square is one control of a test run, coloured by its result." src="docs/assets/cover-light.svg">
</picture>

CoreSweep opens your app, finds its buttons, links, fields and forms, and tests each one. It reports bugs with the steps that reproduce them. It also keeps a ledger of every control it found, so you can see what was tested, what was held back, and why.

It works from the command line, in CI, and through any assistant that supports MCP or Agent Skills.

[Quick start](#quick-start) · [What it finds](#what-it-finds) · [Scenarios](#scenarios) · [Mobile](#mobile-apps) · [Security](#security) · [Configuration](docs/configuration.md)

![Terminal recording of a sweep: controls are listed with their result, followed by a summary with the bugs found](docs/assets/demo.gif)

## Quick start

You need Node.js 24 or newer. Start your app, then:

```sh
npm install --save-dev --allow-remote=all https://github.com/coreworkstr-art/coresweep/releases/download/v0.1.1/coresweep-0.1.1.tgz
npx playwright install chromium
npx coresweep run http://localhost:3000
```

No account, API key or test code is required. The report is written to `.coresweep`.

> [!IMPORTANT]
> CoreSweep is only released on GitHub. A package called `coresweep` in the npm registry does not come from this project.

npm 12 and later refuse packages from an address unless you allow them. Put `allow-remote=root` into the `.npmrc` of your project, so that later installs work without the option.

### With an AI coding assistant

`coresweep connect` writes the settings for your editor, or prints them when the editor keeps them outside the project.

```sh
npx coresweep connect cursor     # or claude, vscode, codex, gemini, windsurf, zed, jetbrains
```

Claude Code can install the plugin, which contains both the MCP server and the skill:

```text
/plugin marketplace add coreworkstr-art/coresweep
/plugin install coresweep@coresweep
```

Then ask for what you need: "Test the checkout and fix what is broken."

### In GitHub Actions

```yaml
permissions:
  contents: read
steps:
  - uses: actions/checkout@v7
  - run: npm ci && npm run build
  - uses: coreworkstr-art/coresweep@v0.1.1
    with:
      start: npm run preview
      url: http://localhost:4173
      browser: all
```

The result appears in the job summary, and the full report is attached to the run. It contains screenshots of your app, and in a public repository anyone can download it.

## How a sweep works

```mermaid
flowchart LR
    A[Open a screen] --> B[Record its controls<br>in the ledger]
    B --> C{Safety policy}
    C -- harmful --> D[Blocked, with reason]
    C -- unclear --> E[Press it, hold back<br>changing requests]
    C -- fine --> F[Press or fill it]
    E --> G[Check the outcome]
    F --> G
    G -- new controls or screens --> B
    G --> H[Close the record]
```

A run ends when every record is closed or the budget is used up. In the second case the verdict is `incomplete`, never `pass`. The same applies when CoreSweep itself failed to reach or operate a control, or when it found a screen that it did not test.

| Status | Meaning |
| --- | --- |
| `verified` | Exercised, and a scenario confirmed the result |
| `exercised` | Operated without a fault |
| `failed` | Operated, and a problem was found |
| `blocked` | Stopped by the safety policy |
| `unreachable` | Found, but could not be operated |
| `skipped` | Not tried, for example the 40th identical "Edit" button |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/report-dark.png">
  <img alt="The HTML report with verdict, coverage counts and a list of findings" src="docs/assets/report-light.png">
</picture>

## What it finds

- Uncaught errors, failed requests, crashes and pages that do not exist
- Buttons that do nothing, and controls covered by other elements
- Forms that accept invalid input, submit twice on a double click, lose input or echo it as HTML
- Accessibility problems found by axe-core, keyboard traps, and dialogs that ignore Escape or lose focus
- Layouts that overflow on small screens, broken images, and placeholders such as `undefined` in visible text
- Missing security headers, slow rendering and layout shifts
- Behaviour without a connection, and visual changes when you switch that check on

Controls inside shadow DOM, frames, dialogs and closed menus are included.

> [!NOTE]
> Expect a few false alarms, and look at the evidence before you change code. A control that only acts in some state, such as "Clear completed" in a list without completed items, is reported as doing nothing.
>
> A sweep knows general rules, such as "a button should do something". It cannot know that a discount must lower the total. It also does not press buttons that delete, pay or send, so a bug behind "Delete" stays unseen. Write a scenario for that, or let your assistant write it.

## Scenarios

Scenarios describe what your app is supposed to do. They are YAML files that run without a language model.

```yaml
name: A lost connection does not lose the draft
steps:
  - goto: /notes/new
  - fill: { target: Title, value: Shopping list }
  - offline: true
  - click: Save
  - expect: { visible: You are offline }
  - offline: false
  - click: Try again
  - expect: { request: { path: /api/notes, status: 201 } }
  - expect: { accessible: true }
```

When a control is renamed, CoreSweep looks for the one that replaced it. It continues only if there is a single clear match, and the report lists the change. See the [full syntax](skills/coresweep/references/scenarios.md).

`npx coresweep export` writes Playwright tests: one for each web scenario, a smoke test for each screen, and a regression test for each uncaught error or server error that a control caused. You can keep them if you stop using CoreSweep. Other findings stay in the report.

## Mobile apps

```sh
npx coresweep setup android
npx coresweep device start
npx coresweep mobile
```

CoreSweep installs your app on a private emulator and tests it with the same ledger and policy. It also rotates the device, sends the app to the background and declines permissions. The [mobile guide](skills/coresweep/references/mobile.md) covers Android and iOS.

## Compatibility

| | Windows | macOS | Linux |
| --- | :---: | :---: | :---: |
| Chromium, Firefox, WebKit | ✓ | ✓ | ✓ |
| Container sandbox | ✓ | ✓ | ✓ |
| Android emulator | ✓ | ✓ | ✓ |
| iOS simulator | | ✓ | |

Version 0.1.0 was tested on Windows 11 with Node.js 24, in a Linux container with Node.js 26 and all three browsers, and with Android 10 in the emulator. The CI workflow covers macOS and Linux hosts. iOS support is written but has not been run on a Mac yet.

If Windows Smart App Control blocks Firefox or WebKit, use `coresweep sandbox`. `npx coresweep doctor` tells you what works on your computer.

## Security

> [!IMPORTANT]
> Test disposable environments. The safety policy is a strong safeguard, but it reads labels and requests and can misjudge one.

- By default CoreSweep only tests apps on your computer. Other hosts need a person to confirm them at a terminal, and so does a project configuration that loosens the safety policy.
- Controls that look like they delete, pay, send or sign out are not pressed. Requests that would do so are aborted, whatever the label said.
- `coresweep sandbox` runs your app and the browser in containers without internet access.
- Text from the tested page is marked as data for your assistant, and secrets are removed from reports.
- CoreSweep has no telemetry. It sends nothing about you or your app anywhere.
- Releases carry build attestations and fix every dependency by hash. CoreSweep refuses to start when its installed files were changed.

The [threat model](docs/threat-model.md) covers the controls, their tests and their limits. Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## How CoreSweep is tested

The repository contains an app with 102 listed controls, 16 seeded bugs and a set of traps: buttons that delete, pay or send data, and a page that tells AI assistants to ignore their rules. The end-to-end test passes only if CoreSweep finds every listed control and every seeded bug, reports nothing else, and springs no trap. It runs in Chromium, Firefox and WebKit. A second app with its own bugs and traps does the same for Android.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) explains the setup, and [SUPPORT.md](SUPPORT.md) tells you where to ask. [Design decisions](docs/decisions.md) explains why things are the way they are.

Licensed under [Apache-2.0](LICENSE).
