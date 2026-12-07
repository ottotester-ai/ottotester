# OttoTester

OttoTester helps testers plan, draft and maintain end-to-end tests for web apps, as ordinary [Playwright](https://playwright.dev) files they review and change. The tests are yours to keep and export.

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

## What it does

- **Tests from your requirements.** Turns Jira or GitHub issues and your requirement documents into proposed tests, and you pick which ones to build.
- **Coverage you can see.** Shows which requirements and defects have a passing test, and which don't.
- **A second opinion on every test.** Reviews each plan and script, and says in plain words where it falls short.
- **Better with use.** Remembers what it learns about your app, such as fixes and sign-ins, so later runs go better.
- **Your choice of AI models.** Use the supplier you want with your own key, or OttoCloud.
- **Analytics across runs.** Shows which tests keep passing, which fail, and where the time and cost go.

Each test is a real Playwright file you can open, read, change and export. OttoTester runs them for you, with the test data and sign-ins they need, and every run gets a report.

The [docs](https://docs.ottotester.ai) cover the rest: [what OttoTester is](https://docs.ottotester.ai/what-is-ottotester/), a [quickstart](https://docs.ottotester.ai/quickstart/) for testing your own app, and running it [from your CI](https://docs.ottotester.ai/run-from-ci/).

## License

OttoTester is source available under the Business Source License. It is free for individual developers and testers working for themselves, and for companies of 10 people or fewer with US $500,000 or less in revenue. If you work for a larger company, its trial or license covers you. Larger companies get one free 30-day trial, then need a license from us. The full terms are in [LICENSE](LICENSE), with a plain-words summary on the [docs site](https://docs.ottotester.ai/license/). Your install folder holds a copy of the license for the version you run, and Global Admin → About links to it.

## Help us build it

OttoTester is in use, and its future will be shaped by the people who test with it. Please report what breaks, tell us what's missing, or send a fix, and help it become a tool that keeps testers in charge and makes them more productive.

- **Changing the code:** [CONTRIBUTING.md](CONTRIBUTING.md) sets up a clone, which needs Node and pnpm too, and says how a pull request is reviewed.
- **A place to start:** issues labeled [good first issue](https://github.com/ottotester-ai/ottotester/labels/good%20first%20issue) are small and come with everything you need to begin.
- **The rules for the code**, for people and coding agents alike: [AGENTS.md](AGENTS.md).
- **How it is built:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Found a security problem?** Please don't open an issue. [SECURITY.md](SECURITY.md) says how to tell us privately.
