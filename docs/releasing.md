# Releasing

`doberge` and `@doberge/beignet` are released together, under one version, as
the two tarballs of one run of `npm run pack:release`. Nothing publishes by
itself, and `npm publish` in a folder of this repository refuses. Below,
`X.Y.Z` is the new version and `../release` an empty folder.

1. **Set the version** in `package.json`, in `packages/beignet/package.json`
   twice (its own, and that of its peer `doberge`) and in `VERSION` of
   `packages/beignet/src/extension.ts`. Run
   `npm install --package-lock-only`. In `CHANGELOG.md`, put
   `## X.Y.Z, <day>` over what stands under `## Unreleased`.
2. **Check it**: the commands under
   [Development](../README.md#development), `npm run check:audit`,
   `npm run regtest` and `npm run regtest:lightning`. The tests fail when
   one of the versions was left behind. `npm run test:beignet:updated` is one
   of those commands: the format that it runs in is the one that mainnet makes,
   and the other tests run in regtest's. Merge.
3. **Pack the merged commit**, from a fresh clone of GitHub with that commit
   checked out:

   ```sh
   SOURCE_DATE_EPOCH=$(git log -1 --format=%ct) npm run pack:release -- ../release
   ```

   It ends with the commit, the size and the SHA-256 of each tarball, or it
   fails. The README says [what it checks](../README.md#release-tarballs).
   The build carries the commit's own time, so anyone who packs that commit
   again gets the same bytes.

4. **Look at what would go out.** This lists the files and publishes nothing:

   ```sh
   npm publish --dry-run ../release/doberge-X.Y.Z.tgz
   npm publish --dry-run ../release/doberge-beignet-X.Y.Z.tgz
   ```

5. **Publish**, the library first, because the adapter peers on exactly that
   version of it. Log in first with `npm login`: npm plans to end publishing
   with a token that skips the second factor on 28 February 2027.

   ```sh
   npm publish ../release/doberge-X.Y.Z.tgz
   npm publish ../release/doberge-beignet-X.Y.Z.tgz
   ```

   npm runs no script of a package that it publishes from a tarball, so what
   was packed and checked is what goes out. A version can be used once: a
   mistake is mended by the next version.

6. **Compare what npm serves** with what was packed. It can take some minutes
   to appear. In a new empty folder beside `release`:

   ```sh
   npm pack doberge@X.Y.Z @doberge/beignet@X.Y.Z
   shasum -a 256 -c ../release/SHA256SUMS
   ```

   Both lines have to end in `OK`. npm's own `shasum` is the SHA-1:
   `npm view doberge@X.Y.Z dist.shasum` gives what
   `shasum ../release/doberge-X.Y.Z.tgz` prints.

7. **Tag the commit** that was packed, and make the release. Its notes are a
   few lines on what is new and a link to
   `https://github.com/coreyphillips/doberge/blob/vX.Y.Z/CHANGELOG.md`, not
   the changelog itself, which can be longer than the 125,000 characters
   GitHub takes:

   ```sh
   gh release create vX.Y.Z ../release/SHA256SUMS --target <commit> --title X.Y.Z --notes-file <notes>
   ```
