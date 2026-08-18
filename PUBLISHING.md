# Publishing `dsh-voice` to the plugin community

`dsh-voice` is already a self-contained bundle: `package.json` declares
`dsh.bundle`, `cordis.patch.yml` contributes the `voice` row, and the
`prepare` script builds from source on git/tarball installs. Publishing means
making it discoverable and installable — nothing about the code has to change.

## Repository layout

```text
dsh-voice/
├── package.json            # dsh.bundle + dsh.client manifest, prepare script
├── cordis.patch.yml        # the layer applied when a profile lists this bundle
├── src/index.ts            # host half: ctx.stt service + /voice/* routes
├── src/client/             # browser half: composer mic button
├── tsconfig*.json          # self-contained (no monorepo project references)
├── tsdown*.config.ts       # self-contained node + client bundles
├── scripts/prepare.mjs     # builds lib/ on git/tarball installs
└── scripts/css-inline.ts   # CSS-Module → inline <style> plugin
```

## 1. Publish to npm

```sh
npm login
pnpm run build              # produces lib/index.js, lib/client.js, lib/types
npm publish --access public
```

Then users install with:

```sh
dsh plugin --profile web add dsh-voice
```

## 2. Tag the repository with `dsh-plugin`

On GitHub, open the repository → **Settings** → **Topics** and add:

```text
dsh-plugin
```

The plugin then appears at https://github.com/topics/dsh-plugin.

## 3. List it in awesome-dsh-plugin (optional)

Submit a PR to
[awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)
following their [contributing guide](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md).
A listing is reviewed against the source: the plugin must install with
`dsh plugin add` and do what its description says.

## 4. Release from a git host (no npm)

Users can install straight from the repository:

```sh
dsh plugin --profile web add github:wencharmwang/dsh-voice
```

pnpm runs the `prepare` script after checkout to build `lib/`. Because pnpm
≥10 requires build allowlisting for git dependencies, the first `add` may
fail — copy the printed package key into the profile's `pnpm-workspace.yaml`
`allowBuilds` and re-run:

```yaml
allowBuilds:
  dsh-voice: true
```

## Verification checklist

- [ ] `pnpm install && pnpm run build` succeeds on a fresh checkout
- [ ] `lib/index.js`, `lib/client.js`, and `lib/types/**/*.d.ts` are produced
- [ ] Repository has the `dsh-plugin` topic and shows on the topic page
- [ ] `dsh plugin --profile web add dsh-voice` installs and activates the `voice` row
