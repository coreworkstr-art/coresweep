# Configuration

`coresweep init` creates `coresweep.config.json`. All keys are optional. Unknown keys are errors, so a typo cannot weaken a setting unnoticed.

```json
{
  "$schema": "./node_modules/coresweep/schemas/config.schema.json",
  "url": "http://localhost:3000",
  "policy": { "mode": "safe", "allow": [] },
  "failOn": "high"
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `url` | | Address of the running app |
| `browser` | `chromium` | `chromium`, `firefox` or `webkit` |
| `routes` | `[]` | Paths to visit even if nothing links to them |
| `exclude` | `[]` | Paths to leave out |
| `storageState` | | Playwright file with a signed-in test session |
| `workers` | `4` | Pages tested at the same time, 1 to 16 |
| `failOn` | `high` | Lowest severity that fails the run |
| `viewports` | 320, 768 and 1440 wide | Sizes for the layout check |
| `scenarios` | `coresweep/scenarios` | Directory of scenario files |
| `output` | `.coresweep` | Directory of the reports |

## Policy

| Key | Default | Meaning |
| --- | --- | --- |
| `policy.mode` | `safe` | `safe` aborts requests that look destructive or cannot be judged. This includes a GET to your app whose address contains a word such as "delete" or "logout". `strict` aborts every request that changes state. |
| `policy.allow` | `[]` | Risk categories you permit, for example `["payment"]`. The report names the category of each blocked control. |
| `policy.allowOrigins` | `[]` | Other origins that may receive state-changing requests, such as your API |
| `policy.thirdParty` | `read` | `block` stops all requests to other origins |
| `policy.dangerWords` | `[]` | Words that mark a control as destructive in your app. They add to the built-in lists. |

### Settings that need approval

The configuration file travels with the project, so a cloned repository or a pull request could switch the protection off. These settings only work after a person agreed to them:

- any entry in `policy.allow`
- entries in `policy.allowOrigins` that are not on this computer
- `mobile.network` set to `on`

```sh
npx coresweep approve
```

The command lists the settings and asks at the terminal. The approval belongs to this directory, exactly these settings and one app: the origin of `url`, and the path in `mobile.app`. The content of the app file is not part of it. If the project asks for more later or points to another app, CoreSweep stops and asks again. To approve another address, name it: `npx coresweep approve http://localhost:4000`.

In CI, `npx coresweep approve` prints a value for `CORESWEEP_APPROVED_POLICY`. Store it as a variable of the repository, outside the files a pull request can change.

## Budget

| Key | Default | Meaning |
| --- | --- | --- |
| `budget.maxMinutes` | `20` | Time limit. Controls not reached are listed as skipped. |
| `budget.maxScreens` | `50` | Limit of screens. If the app has more, the report names those that were not tested, and the run is incomplete. |
| `budget.maxElements` | `1000` | Limit of controls to exercise |
| `budget.maxSimilar` | `3` | How many controls of a group of look-alikes to exercise, such as "Edit" in table rows |

## Checks

All are on except `visual`: `accessibility`, `responsive`, `keyboard`, `security`, `performance`, `content`, `forms`, `offline`, `visual`. The performance check needs Chromium.

## Mobile

See [the mobile guide](../skills/coresweep/references/mobile.md).

## Sign-in

Record a session with a test account and point `storageState` at the file:

```sh
npx playwright codegen --save-storage=auth.json http://localhost:3000
```

Keep `auth.json` out of version control. CoreSweep does not press sign-out controls, so the session survives the run.

## Environment variables

| Variable | Meaning |
| --- | --- |
| `CORESWEEP_AUTHORIZED_HOSTS` | Comma-separated hosts that CI may test |
| `CORESWEEP_APPROVED_POLICY` | Approved settings that loosen the policy, see above |
| `CORESWEEP_HOME` | Replaces `~/.coresweep` |
| `CORESWEEP_APPIUM_SERVER` | Address of an Appium server on this computer to use instead of a private one |
| `CORESWEEP_RUN_LIST` | File to which each run appends the name of its report directory |
| `CORESWEEP_*` | Values for scenarios. Values of four characters or more are removed from all reports. |
