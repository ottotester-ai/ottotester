# OttoTester

OttoTester tests your web app for you. Point it at an app that is running, and its AI agents explore the app, decide what to test, write the tests, run them, and fix a test when the app changes. The tests are ordinary [Playwright](https://playwright.dev) files, so they are yours to read, keep and run without OttoTester.

## Who it is for

Teams that need end-to-end tests but have no time to write and maintain them by hand:

- QA leads starting test coverage on a new app.
- Engineering managers who want a safety net without hiring an automation team.
- Developers who would rather ship features than fix tests that broke when a button moved.

It runs on your own computer or servers, and you choose where the AI models come from. To test your app, it sends what it sees on your app's pages to those models. Your tests, runs and reports stay on your machine.

## Install

You need [Docker](https://docs.docker.com/get-docker/), running. Nothing else: no clone, no Node.

On Mac or Linux:

```bash
curl -fsSL https://docs.ottotester.ai/install.sh | bash
```

On Windows, in PowerShell:

```powershell
irm https://docs.ottotester.ai/install.ps1 | iex
```

It checks Docker, downloads the newest release, and asks a few questions: where your AI models come from, and the key for them. Then it starts OttoTester and prints its address, <http://localhost:8090> unless you pick another port. Sign up there; the first account runs the install.

To start, stop, update or remove it later, see [Run your own copy](https://docs.ottotester.ai/your-own-copy/).

## Your first passing test

If you do not have an application to test yet, OttoTester ships one: OrangeHRM, an open-source HR app. We don't own it. It comes under its own license, the GPL (version 3 or later), which covers only the demo app, not OttoTester.

From the install folder, `~/ottotester` unless you chose another:

```bash
./ottotester demo
```

On Windows, that is `.\ottotester.ps1 demo`. The first time, the demo app takes a few minutes to install. The helper then asks for a personal token. Make one in OttoTester under **Account Settings → API tokens** and paste it.

Then open the application "OrangeHRM demo" in OttoTester, go to its run templates, and start "OrangeHRM demo — seeded generation". The demo app itself is at <http://localhost:8080>. Sign in to it as `Admin` / `Ohrm@1423`, OrangeHRM's own defaults.

## What you get

- **Tests for your app**, planned and written by the agents. Each one is a real Playwright test file you can open and read. It runs under plain `npx playwright test`, with no OttoTester in the loop.
- **A report for every run**, with each test's result and Playwright's own report for each test.
- **Tests that keep working.** When a test breaks because the app changed, OttoTester reads what happened, fixes the test and runs it again.

The [docs](https://docs.ottotester.ai) cover the rest: [what OttoTester is](https://docs.ottotester.ai/what-is-ottotester/), a [quickstart](https://docs.ottotester.ai/quickstart/) for testing your own app, and running it [from your CI](https://docs.ottotester.ai/run-from-ci/).

## License

OttoTester is free for individual developers and testers working for themselves, and for companies of 10 people or fewer with US $500,000 or less in revenue. If you work for a larger company, its trial or license covers you. Larger companies get one free 30-day trial, then need a license from us. The full terms are in [LICENSE](LICENSE), with a plain-words summary on the [docs site](https://docs.ottotester.ai/license/). Your install folder holds a copy of the license for the version you run, and Global Admin → About links to it.

## Contributing

- **Changing the code:** [CONTRIBUTING.md](CONTRIBUTING.md) sets up a clone, which needs Node and pnpm too, and says how a pull request is reviewed.
- **A place to start:** issues labeled [good first issue](https://github.com/ottotester-ai/ottotester/labels/good%20first%20issue) are small and come with everything you need to begin.
- **The rules for the code**, for people and coding agents alike: [AGENTS.md](AGENTS.md).
- **How it is built:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Found a security problem?** Please don't open an issue. [SECURITY.md](SECURITY.md) says how to tell us privately.
