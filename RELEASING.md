# Releasing Linklet

## One-time npm setup

In GitHub repository settings, create an `npm-staging` environment. Under
**Deployment branches and tags**, choose **Selected branches and tags** and
add a branch rule for `main` only. Protect `v*` release tags with a ruleset
that prevents updates and deletions.

Once [`.github/workflows/stage-release.yml`](.github/workflows/stage-release.yml)
is on `main`, open the `opencode-linklet` package settings on npmjs.com and
[add a GitHub Actions trusted publisher](https://docs.npmjs.com/trusted-publishers/):

- Owner: `ryanmeador`
- Repository: `opencode-linklet`
- Workflow filename: `stage-release.yml`
- Environment: `npm-staging`

Leave direct publishing and dist-tag management disabled. The workflow uses
OIDC to stage the package, so it needs no npm secret. Set up the trusted publisher
when ready to stage and approve the next release; npm gives a new connection
two days to complete its first successful publication.

The workflow disables automatic npm provenance because the dispatch commit and
the tagged source commit can differ.

## Stage and approve a release

1. Bump the package and lockfile versions together with
   `npm version <version> --no-git-tag-version`. Commit the release changes,
   then create and push the matching `v<version>` tag.
2. On GitHub, run **Stage release** from the default branch. Enter the tag and
   select **Create a GitHub draft and stage on npm after validation**. Leave it
   unchecked to run the checks and download the tested tarball without staging.
   The workflow source comes from the default branch; the plugin comes from the
   tag.
3. Review the workflow's test and dependency audit results. Approve the staged
   npm package with 2FA in **Staged Packages** on npmjs.com or with
   `npm stage approve <stage-id>` using the ID in the workflow log. Review and
   publish the GitHub draft through the link in the workflow summary.
4. Confirm `npm view opencode-linklet dist-tags` shows the new version as
   `latest`, then try `opencode plugin add opencode-linklet` in a clean
   OpenCode config.

Both staging jobs use the same tested tarball and check that the tag still
points to the tested commit. If only one fails, rerun the failed job. If a tag
moved after npm accepted a stage, reject that stage with
`npm stage reject <stage-id>` before rerunning. Otherwise, approve an existing
stage rather than submitting the version again. A GitHub draft with a matching
asset can be reused; the workflow leaves differing assets and published
releases intact.
