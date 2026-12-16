Releases are automated in CI. A maintainer starts one from the Actions tab and approves it on npmjs.com; nothing is
published from a laptop.

## Steps

1. In the Actions tab, run **Prepare release** and pick `patch`, `minor` or `major`. It raises the version on a
   branch `release/vX.Y.Z` and opens a pull request `Release vX.Y.Z` with the notes since the previous release.
   The pull request ends with a reminder of the two clicks below.
2. On the pull request, click **Approve workflows to run**. GitHub holds workflow runs on a pull request that a
   workflow opened until a maintainer approves them, and the required `build` check comes from that run. Then
   review and merge the pull request.
3. The merge changes `package.json` on `main`, which starts the **Release** workflow. It reads the version from
   `package.json`, runs the same checks as `build`, stages the version on npm with trusted publishing, tags the
   merged commit `vX.Y.Z` and creates the GitHub release.
4. Approve the staged version. Sign in to [npmjs.com](https://www.npmjs.com/package/@sebesjoberg/logkit), open the
   Staged Packages tab, review the version and approve it with two-factor authentication. From a terminal,
   `npm stage list @sebesjoberg/logkit` shows the stage id and `npm stage approve <stage-id>` approves it.

**The version cannot be installed until step 4 is done.** The tag and the GitHub release exist from step 3, and the
summary of the Release run says that the version waits for approval.

## Running Release again

A step that is already done is skipped, so a run that finds nothing to do does nothing.

- The tag is created only after staging succeeded. A run that finds the tag does not stage again; it creates the
  GitHub release if that is missing, and says in its summary whether the version still waits for approval.
- If a run staged the version and then failed before the tag, use **Re-run failed jobs** on that run. A new run
  would try to stage the same version again, which npm refuses. Release recognises that refusal and goes on to the
  tag; if it does not, run Release by hand with `already_staged`.
- To stage a version again after rejecting it on npm, delete the tag and the GitHub release first. It is usually
  simpler to release the next patch version.
- Release can be run by hand from the Actions tab. It stages and tags only from `main`; with `dry_run` it runs the
  checks only.

To prepare a release without the first workflow, run `npm version <patch|minor|major> --no-git-tag-version` on a
branch and open the pull request yourself.

## Versioning

Versions follow [Semantic Versioning](https://semver.org/). While the version is `0.x`, a breaking change raises the minor and
everything else the patch. From 1.0, a breaking change raises the major, a feature the minor and a fix the patch.

The GitHub releases are the changelog. Their notes are generated from the titles of the merged pull requests,
grouped by label.

## One-time setup

- In the repository's Actions settings, allow GitHub Actions to create pull requests. Prepare release opens its
  pull request with the workflow token.
- On npmjs.com, add a trusted publisher to the package: GitHub Actions, repository `sebesjoberg/logkit`, workflow
  `release.yml`, no environment, and leave **Allow npm publish** unchecked. The workflow can then only stage a
  version, and a maintainer has to approve it. A new trusted publisher expires unless it is used within two days,
  so add it shortly before the first release.
- The maintainer who approves needs two-factor authentication on their npm account.
