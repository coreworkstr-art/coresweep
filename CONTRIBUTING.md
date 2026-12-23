# Contributing

You need Node.js 24 or newer.

```sh
npm ci --ignore-scripts
npx playwright install chromium
npm run build
npm test
```

| Command | What it runs |
| --- | --- |
| `npm run test:unit` | Unit and property tests |
| `npm run test:e2e` | Sweeps of the fixture app, scenarios, command line and MCP server |
| `CORESWEEP_TEST_BROWSERS=chromium,firefox,webkit npm run test:e2e` | The same in all browsers |
| `CORESWEEP_TEST_DOCKER=1 npm run test:e2e` | Adds the container sandbox |
| `CORESWEEP_TEST_ANDROID=emulator-5580 npm run test:e2e` | Adds the Android fixture app |
| `npm run test:mutation` | Mutation tests of the safety-critical code, at least 80 % must be caught |
| `npm run acceptance` | Installs the packed release into an empty project and tests it there. Add `-- --docker` for the sandbox, `-- --self-test` to check the acceptance test itself, `-- --repeat 50` to look for unstable results |
| `npm run lint` | Biome |

The end-to-end tests use `dist`, so build first. The container test also needs the image to match your changes: `docker build -t coresweep-runner:$(node -p "require('./package.json').version") -f dist/sandbox/Dockerfile .`

`fixtures/web/orchard.mjs` is an app with a known list of controls, seeded bugs and traps. A new check needs a seeded bug there. The sweep test then proves that the bug is found and that nothing else is reported. A change to the safety policy needs a trap.

`fixtures/web/pantry.mjs` is an app without known problems and a list of faults that can be added one at a time. The acceptance test expects silence on the clean app and the matching rule for every fault. `test/e2e/field.test.ts` holds the smallest page for each problem CoreSweep once had with an independent app. Add one there when you fix such a problem.

Please open an issue before large changes, and follow the [code of conduct](CODE_OF_CONDUCT.md). For vulnerabilities, follow [SECURITY.md](SECURITY.md).

Dependencies are fixed in `npm-shrinkwrap.json`, which is part of the package. The files under `tools` do the same for Appium. When you update Playwright, update the version and digest in `src/sandbox/Dockerfile` as well; a test compares them. [Releasing](docs/releasing.md) describes how a version is published.

By contributing you agree that your work is licensed under Apache-2.0.
