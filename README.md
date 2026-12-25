# 🏳️ skpm-skripts

All skripts available in [SKPM](https://github.com/Skriptlabs-MC/skpm), and the `skpm` tool that checks and publishes them.
Browse them at [sk.efenow.xyz](https://sk.efenow.xyz).

## 📦 Publish a package

You need [Node.js](https://nodejs.org) 22.2 or newer. Nothing else has to be installed.

```
npx github:Skriptlabs-MC/skpm-skripts init mypackage
npx github:Skriptlabs-MC/skpm-skripts publish mypackage --dry-run
GITHUB_TOKEN=... npx github:Skriptlabs-MC/skpm-skripts publish mypackage
```

`publish` checks the format, scans the code, writes the changelog and opens a pull request here. Run it again after
increasing `version` to publish an update. [CONTRIBUTING.md](CONTRIBUTING.md) describes the format, the token and the
review. You can also publish from GitHub Actions in your own repository, see
[Publish from your own repository](CONTRIBUTING.md#6-publish-from-your-own-repository).

| Command | Description |
|---------|-------------|
| `init <name>` | Create a package folder from a template |
| `validate [folder...]` | Check the format |
| `scan [folder...] [--json]` | Look for unsafe code, without the network |
| `moderate <folder>` | Scan plus LLM review, as in the pull request |
| `changelog <folder> [--message ...]` | Add a `CHANGELOG.md` section for the current version |
| `publish <folder> [--message ...] [--dry-run]` | Do all checks and open or update the pull request |

## 🔧 For maintainers

`index.json` is generated. Do not edit it: the *Index* workflow rescans the packages on every push to `main` and once a
day, writes their `security` field, regenerates the index with the hashes of `main.sk` and `package.json`, signs it, and
commits the result.

The *Moderation* workflow gives every open pull request to `main` the label `auto-pass` or `staff-review` and a comment. It
runs when *Checks* runs and once an hour. Both labels are created on its first run. Its result is only for the commit
that the comment names, and a new commit can arrive at any time. So look at the comment and merge with the command in it:

```
gh pr merge <number> --match-head-commit <commit>
```

To repeat a review, for example after an outage of the LLM service, run *Moderation* by hand with the number of the pull
request.

| Command | Description |
|---------|-------------|
| `index [--security [--review]]` | Regenerate `index.json`. `--security` rescans first, `--review` also sends scripts to the LLM that never had an LLM review |
| `verify [--public-key <key>]` | Check the hashes, and the signature if a key is given |
| `keygen <file>` | Create a signing key. The file must be outside of any Git repository |

### Setup

All of this is optional except the first point. Without the secrets, reviews are static scans only and the index has no
signature.

1. *Settings → Actions → General*: allow Actions. If `main` is protected, allow GitHub Actions to push to it, because the
   *Index* workflow commits there. If you use an Actions event policy, it must allow `workflow_run`, `schedule` and
   `workflow_dispatch`. GitHub turns off scheduled workflows in a public repository after 60 days without activity. The
   *Actions* tab shows a button to turn them on again.
2. Secret `OPENROUTER_API_KEY`: a key from [OpenRouter](https://openrouter.ai/settings/keys) for the LLM review. The free
   models allow 20 requests per minute and 50 per day. A pull request needs one request per changed script, and one more
   after the merge. When the limit is reached, pull requests go to the staff.
3. Variable `OPENROUTER_MODELS`: other models, separated by commas and tried in this order. Free models come and go, so
   check this list if every review fails. The default is
   `z-ai/glm-5.3:free,prime-intellect/intellect-4:free,nvidia/nemotron-3.5-super-vl:free`.
4. Secret `SKPM_SIGNING_KEY`: run `node tools/skpm.mjs keygen ~/skpm-signing.pem`, store the content of that file as the
   secret, and keep a copy in a safe place. Put the printed public key into the variable `SKPM_PUBLIC_KEY` here and into
   `public-key` in the plugin's configuration.
5. Run the *Index* workflow by hand once with *review* checked, to have the existing packages reviewed by the LLM.

### Security of the review

- The *Moderation* workflow handles pull requests of strangers and has secrets. It runs only code from `main` and reads
  the files of the pull request through the API as data. Keep it that way. It does not use `pull_request_target`, which
  GitHub [blocks by default](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target)
  in public repositories.
- A package belongs to the GitHub user in its published `author` field. A pull request by anyone else goes to the staff.
- The LLM can raise the risk of the static scan but not lower it, because a script may try to manipulate it.
- The static scan knows common dangerous code. It cannot prove that a script is safe, so nothing is merged automatically,
  and `auto-pass` is a hint and not an approval.

Run the tests with `npm test`.
