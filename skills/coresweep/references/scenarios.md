# Scenario syntax

Scenarios are YAML files in `coresweep/scenarios`. They run without a language model, and each one starts in a clean browser context or a freshly cleared app.

```yaml
name: Signing up creates an account
tags: [signup, smoke]
steps:
  - goto: /signup
  - fill: { target: Email, value: ada@example.com }
  - fill: { target: Password, value: "${env.CORESWEEP_PASSWORD}" }
  - check: I accept the terms
  - click: Create profile
  - expect: { visible: "Welcome, Ada" }
  - expect: { request: { method: POST, path: /api/signup, status: 201 } }
  - expect: { noErrors: true }
```

Optional top-level keys: `description`, `tags`, `viewport` (`{ width, height }`), `colorScheme` (`light` or `dark`) and `locale`.

## Targets

A plain string is what a user would call the control or text. When it matches more than one element the step fails, so be more exact:

```yaml
- click: { role: button, name: Edit, nth: 2 }
- click: { testId: save }
- fill: { target: { label: Email }, value: ada@example.com }
- expect: { visible: { text: Saved } }
- expect: { visible: { css: "#total" } }   # web only, last resort
```

## Actions

| Action | Example | Where |
| --- | --- | --- |
| `goto` | `goto: /cart` | web |
| `click`, `tap` | `click: Save` | both |
| `fill` | `fill: { target: Name, value: Ada }` | both |
| `select` | `select: { target: Plan, value: Team }` | web |
| `check`, `uncheck` | `check: Remember me` | both |
| `hover` | `hover: Help` | web |
| `press` | `press: Escape` | web |
| `upload` | `upload: { target: Avatar, name: a.txt, content: hello }` | web |
| `back` | `back: true` | both |
| `reload` | `reload: true` | web |
| `offline` | `offline: true` | web, Android |
| `mock` | `mock: { path: /api/cart, status: 500, json: { error: down }, delayMs: 200 }` | web |
| `swipe` | `swipe: up` | mobile |
| `rotate` | `rotate: landscape` | mobile |

## Expectations

| Expectation | Example |
| --- | --- |
| `visible`, `hidden` | `visible: Order placed` |
| `enabled`, `disabled` | `disabled: Pay` |
| `checked`, `unchecked` | `checked: Dark mode` |
| `text` | `text: { target: { role: status }, contains: Saved }` |
| `value` | `value: { target: Quantity, is: "2" }` |
| `count` | `count: { target: { role: button, name: Edit }, is: 5 }` |
| `noErrors` | `true`: no uncaught error, failed request or crash so far |
| `url`, `title` (web) | `url: /orders` |
| `request` (web) | `request: { method: POST, path: /api/orders, status: 201 }` |
| `accessible` (web) | `true`: no axe-core violation on the current page |

Every step waits for its target, so there is no `sleep`.

A control counts as `verified` when a step used it and a later expectation passed. Hovering is not enough. An expectation never falls back to a similar control, so update it when a text changes. The scenario fails when a step leads to another origin.

## Secrets

`${env.CORESWEEP_NAME}` reads an environment variable. Only names that start with `CORESWEEP_` can be read. Their values are removed from reports, and no screenshot is taken on mobile after one was used.

## Safety

Scenarios obey the same policy as a sweep. A step that would buy, delete or send something fails with the name of the risk category. After a step with an unclear label, such as "OK", requests that change state stay blocked until the next `goto` or `reload`. If a cookie banner comes first, add `reload: true` after the step that closes it. A person can allow that category in `coresweep.config.json` for a disposable test account and confirm it with `npx coresweep approve`.
