# Releasing c8080

The compiler is published to npm as
[c8080](https://www.npmjs.com/package/c8080) by the **publish** workflow
(`.github/workflows/publish.yml`), with npm trusted publishing and a
provenance statement. No npm token is involved. Replace `X.Y.Z` with the new
version.

The browser playground is not part of the npm package. rk86.ru/c8080 serves a
copy kept in `rk86-js`: run `just build-playground` here, commit
`docs/playground.js`, then `just update-c8080` there.

## 1. Prepare the release

1. `just bump` runs the tests and sets the next patch version in
   `package.json` (`just bump minor` or `just bump major` for the others).
2. Commit as `chore(release): X.Y.Z` and get it onto `main`.

## 2. Tag

From a clean `main` that matches `origin/main`:

```sh
git checkout main && git pull --ff-only
just tag                 # pushes vX.Y.Z
```

The tag starts the workflow:

1. `check` fails unless the tag is `v` plus the version in `package.json`
   and the tagged commit is on `main`, then runs the tests.
2. `npm` builds `dist/`, compiles a small program with it under Node, and
   publishes. A version that is already on npm counts as done, so a failed
   run can be re-run.

A version on npm cannot be replaced. To withdraw one, deprecate it
(`npm deprecate c8080@X.Y.Z "<reason>"`) and release a fixed version.

## If publishing fails

**E403 or E404 before uploading**: the trusted publisher on npmjs.com must
name repository `begoon/c8080-js`, workflow `publish.yml` and environment
`npm`. Check it with `npm trust list c8080`. Do not add an npm token instead.

## One-time setup

1. The workflow uses the GitHub environment `npm`, which GitHub creates on
   the first run. Add required reviewers to it to gate publishing.
2. Add the trusted publisher (needs `npm login` and your one-time
   password):

   ```sh
   npm trust github c8080 --file publish.yml \
     --repository begoon/c8080-js --environment npm --allow-publish
   ```

3. Optionally, set the package on npmjs.com to disallow publishing with
   tokens.
