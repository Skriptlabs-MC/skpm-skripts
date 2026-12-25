## 👋 Hello Contributors!

Thank you for contributing to our project. It's an honour. Please follow these guidelines to make sure that your pull
request gets accepted and your project gets added into the system.

### 1) Quick start

You need [Node.js](https://nodejs.org) 22.2 or newer and a GitHub account.

```
npx github:Skriptlabs-MC/skpm-skripts init yourpackage
```

This creates a folder with a `package.json` and a `main.sk`. Edit both, and then:

```
npx github:Skriptlabs-MC/skpm-skripts publish yourpackage --dry-run
GITHUB_TOKEN=... npx github:Skriptlabs-MC/skpm-skripts publish yourpackage
```

The first command only checks. The second one writes the changelog, forks this repo if you cannot push to it, and opens a
pull request from the branch `skpm/yourpackage`. If that pull request is still open, it is updated. The branch belongs to
the tool: other commits on it are overwritten.

`GITHUB_TOKEN` is a [personal access token (classic)](https://github.com/settings/tokens/new) with the scopes `public_repo`
and `workflow`. The second scope lets GitHub bring your fork up to date when a workflow changed here. The tool never prints
the token.

The `author` in `package.json` must be the GitHub user name that the token belongs to, and `publish` stops if it is not. An
existing package belongs to its published `author`.

You can also open a pull request by hand. It must only add or change files of your own package.

### 2) Repo file structure

```
repo/
 ├─ index.json            (generated, do not edit)
 └─ packages/
    └─ yourpackage/
       ├─ package.json
       ├─ main.sk         (at most 256 KiB)
       ├─ CHANGELOG.md    (optional, written by "publish")
       └─ logo.png        (optional, a real PNG of at most 256 KiB and 4096x4096 pixels)
```

No other files are allowed.

### 3) package.json structure

Only touch the *package.json* of your own projects! This is an example.

```json
{
  "name": "anticheat",
  "displayname": "Advanced AntiCheat",
  "version": "1.2.0",
  "description": "Advanced anti-cheat skripts with powerful tools for moderation.",
  "short": "Stops cheaters using Skript",
  "author": "efenow",
  "website": "https://sk.efenow.xyz/anticheat",
  "media": {
    "logo": "https://sk.efenow.xyz/logos/anticheat",
    "youtube": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "screenshots": ["https://example.org/anticheat1.png"]
  },
  "depends": ["economy"],
  "conflicts": ["simpleanticheat"],
  "pluginDepends": {
    "SkBee": ">=2.8.0",
    "Vault": ">=1.7.3"
  },
  "skript": ">=2.7",
  "tags": ["security", "anticheat", "utility"],
  "minServer": "1.20",
  "license": "MIT"
}
```

| Field | Required | Rule |
|-------|----------|------|
| `name` | yes | The folder name. Letters, digits, `_` and `-` |
| `displayname` | yes | The name that people see, at most 60 characters |
| `version` | yes | Numbers such as `1.2.0`. Increase it with every change |
| `description` | yes | The full description, one line of at most 2000 characters |
| `short` | no | One line of at most 120 characters for the package list. Without it, the list shows the start of the description |
| `author` | yes | Your GitHub user name. Pull requests of anyone else for this package go to the staff |
| `website` | no | An https URL. The page of your package is `https://sk.efenow.xyz/<name>` |
| `media.logo` | no | Always `https://sk.efenow.xyz/logos/<name>`. It shows your `logo.png`, or a generated logo if you have none |
| `media.youtube`, `media.screenshots` | no | A YouTube URL, and up to 10 https URLs |
| `depends` | yes | Other **Skripts** in this repo that yours needs, or `[]`. Circular dependencies are not allowed |
| `conflicts` | no | Skripts in this repo that must not be installed together with yours |
| `pluginDepends` | yes | **Plugins** that yours needs with their minimum versions, or `{}` |
| `skript`, `minServer` | yes | The minimum versions of Skript and Minecraft |
| `tags` | yes | 1 to 10 tags of lowercase letters, digits and `-` |
| `license` | yes | For example `MIT` |

Minimum versions are written as `>=1.2` or `1.2`, which mean the same. Other forms such as `^1.2` are not supported.

Do not add a `security` field. Our CI writes it after the merge and replaces whatever is there. A pull request with a
`security` field that differs from the published one goes to the staff.

### 4) CHANGELOG.md

```
## 1.2.0 - 2026-12-25
- Detects flying

## 1.1.0 - 2026-11-02
- Fixes the kick message
```

The newest version comes first, and the first section must be for the current `version`. `publish` and `changelog` add the
section if it is missing. The text comes from `--message`, or else from the subjects of the Git commits that touched your
package folder since the previous version.

### 5) AI security and moderation

**Now before you think this is some AI jargon, calm down!** This is a pretty logical system which protects servers from
installing "virus" Skripts. We need this because we can't hand-inspect every single project that gets sent.

```
Your pull request
      │
      ▼
 Pre-check (format, JSON, files)
      │
      ▼
 Static scan: known dangerous code, such as op, console commands,
      │        permissions, Java, network and file access, hidden triggers
      ▼
 LLM review through OpenRouter
      │  it can only raise the risk of the static scan
      ▼
 Risk score (0-100)
      │
 ┌────┴────┐
 ▼         ▼
auto-pass  staff-review
 (0-49)     (50-100)
```

The result is a label and a comment on your pull request, usually within minutes and at the latest after about an hour. It
counts for the commit that the comment names, so a new commit gets a new review. A maintainer merges in both cases. Run `scan` to see the
result of the static scan beforehand. `moderate` runs the whole review if you set your own `OPENROUTER_API_KEY`, and prints
something like this:

```json
{
  "risk": 90,
  "flags": [
    "line 12: Gives or removes operator status (90)",
    "LLM: Grants operator permissions to anyone who writes a secret word in the chat"
  ],
  "summary": "The script gives operator status under certain chat triggers.",
  "llm": "used",
  "model": "z-ai/glm-5.3:free",
  "result": "staff-review"
}
```

The scan reads the text between two `###` lines too and flags them, because older Skript versions run that text. Use `#` for
every line of a long comment.

A high risk is no accusation. Many good Skripts need powerful features, and then a person looks at them. If the LLM cannot
be reached, the pull request goes to the staff too. The LLM gets your script and the public data in your `package.json`.
Providers of free models may store what they receive.

After the merge, CI records the result in the `security` field: `llm-reviewed` if an LLM saw this version, or `static-scan`
if only the static scan ran.

### 6) Publish from your own repository

Keep your package in a repo of your own, and let GitHub Actions open the pull request here, for example for each version tag:

```yaml
name: Publish
on:
  push:
    tags: ["v*"]
permissions:
  contents: read
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: Skriptlabs-MC/skpm-skripts@main
        with:
          folder: .
          token: ${{ secrets.SKPM_TOKEN }}
```

`folder` is the folder with your `package.json` and `main.sk`. Its other files are ignored. `fetch-depth: 0` loads the
history for the changelog. The other inputs are `message` and `dry-run`.

`SKPM_TOKEN` is a secret in your repo with the token from [Quick start](#1-quick-start). The built-in token of the workflow
does not work, because it cannot fork this repo or open a pull request in it.
