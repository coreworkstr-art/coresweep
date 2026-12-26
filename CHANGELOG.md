# Changelog

## Unreleased

- A missing page is reported even when its address contains the word "favicon"

## 0.1.0

First release.

- Autonomous sweeps of web apps in Chromium, Firefox and WebKit with a coverage ledger
- Android and iOS apps through Appium. iOS support has not been tested on a Mac yet.
- Sweeps close dialogs and consent banners that cover a page, press Enter in fields without a button, and find controls that only show under the mouse
- Forms with an email field and a neutral button such as "Save" are submitted. Use an app instance that cannot reach real mailboxes.
- Set-up screens and wizards that need no server are filled in and passed, so the app behind them is tested too. At most five controls behind a form that sends data are tried, because each one submits the form again.
- A run that loses its Android device, or fails to reach or operate a control, ends as incomplete
- An app that starts with a sign-in is reported as incomplete until a test session is configured
- YAML scenarios with self-healing targets and export to Playwright Test
- Safety policy for controls and requests, with word lists for more than 25 languages
- A project configuration that loosens the policy needs a person's approval (`coresweep approve`). The approval is for one app.
- Requests of web workers are judged like those of the page. What a page sends while it is being left is judged in Firefox and WebKit, and not sent in Chromium. When CoreSweep closes a page of its own, the page can write nothing any more in any browser.
- Screens and scenarios that were not tested are listed in the report, and the run is incomplete
- Every dependency, the runner image and Appium are fixed by hash, and changed installations refuse to start
- Container sandbox without internet access
- MCP server, agent skill and Claude Code plugin
- Reports as HTML, Markdown, JSON, JUnit and SARIF
- GitHub Action
