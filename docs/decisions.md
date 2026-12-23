# Design decisions

## The core does not call a language model

The assistant you already use does the reasoning through the skill and the MCP server. The core only clicks, measures and records. Runs are repeatable, cost nothing per run, need no API key and send no page content anywhere.

## Coverage is a ledger

A percentage hides what is missing. Every control that CoreSweep finds gets a record that must be closed with a status and, unless it was exercised, a reason. A run with open records or an exhausted budget is `incomplete` and cannot pass.

## Two safety checks

Labels can lie and requests can be ambiguous, so both are checked. A control with an unclear label is pressed while all state-changing requests are held back.

## Approvals live outside the project

A configuration file is code from whoever wrote the repository. It may tighten the policy freely. Loosening it takes a person, and the approval is a hash of the exact settings, so a later change to the file cannot reuse it.

## A new page for every control

Each control is exercised in a fresh browser context by repeating the shortest known path. This costs time, but one control cannot spoil the result of the next, and each finding comes with steps that work.

## Playwright for the web, Appium for mobile

Playwright drives Chromium, Firefox and WebKit with one interface and can intercept requests. Appium is the maintained way to drive Android and iOS through one protocol. CoreSweep talks to it with a small client of its own instead of adding a second automation framework as a dependency.

## Healing repairs the lookup, never the expectation

When a target is gone, CoreSweep compares the remembered control with those on the page. It continues only if one candidate is clearly the best, and it reports the change. In CI it never updates its memory.

## One package

The command line, MCP server, skill and library share the same core and version. A single npm package is easier to verify than several that must match.

## Apache-2.0 and readable code

A tool that drives a browser with your session should be open to inspection. Release attestations prove where a package came from. Minified or obfuscated JavaScript can still be read by anyone who wants to, and it would keep honest users from checking what they run.
