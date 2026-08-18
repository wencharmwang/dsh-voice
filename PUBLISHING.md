# Publishing `@deepseek-ai/dsh-voice` to the plugin community

DeepSeek Harness plugins are discovered through the
[`dsh-plugin`](https://github.com/topics/dsh-plugin) GitHub topic. To publish
`dsh-voice` so other developers can find and use it, do three things: put it in
its own repository, tag that repository with `dsh-plugin`, and (optionally)
publish it to npm.

## 1. Extract the package into its own repository

The plugin currently lives in the `deepseek-harness` monorepo at
`packages/voice/dsh-voice/`. Create a standalone repository for it:

```sh
# Inside the deepseek-harness checkout:
cd /path/to/deepseek-harness

# Split the subtree into a new branch containing only the plugin:
git subtree split --prefix=packages/voice/dsh-voice -b dsh-voice

# Create the new repo and push:
mkdir ../dsh-voice && cd ../dsh-voice && git init
git pull ../deepseek-harness dsh-voice
git remote add origin git@github.com:<you>/dsh-voice.git
git push -u origin main
```

### Files to add to the standalone repo

```text
LICENSE          # copy the MIT license (the monorepo root LICENSE)
.gitignore       # node_modules/, lib/, *.tsbuildinfo
README.md        # already ships with the package
```

## 2. Point `workspace:` dependencies at published versions

In the standalone repo, replace every `workspace:^` range in `package.json`
with a real npm range. As of this writing the `dsh` family publishes
`0.1.0-rc.5`:

```jsonc
{
  "dependencies": {
    "@deepseek-ai/schemastery": "^3.18.1",
    "@huggingface/transformers": "^3.0.0",
    "react": "^18.2.0"
  },
  "peerDependencies": {
    "@deepseek-ai/cordis": "^0.1.0-rc.5",
    "@deepseek-ai/dsh-client-locale": "^0.1.0-rc.5",
    "@deepseek-ai/dsh-client-runtime": "^0.1.0-rc.5",
    "@deepseek-ai/dsh-client-ui-conversation": "^0.1.0-rc.5",
    "@deepseek-ai/dsh-client-ui-slots": "^0.1.0-rc.5",
    "@deepseek-ai/dsh-home-paths": "^0.1.0-rc.5",
    "@deepseek-ai/dsh-host-webserver": "^0.1.0-rc.5",
    "@deepseek-ai/dsh-invariants": "^0.1.0-rc.5",
    "@deepseek-ai/dsh-settings": "^0.1.0-rc.5"
  }
  // …devDependencies likewise, plus @types/react "~18.3.1"
}
```

The standalone repo builds with its own `tsconfig*.json` + `tsdown.config.ts`;
pin `tsdown` and `typescript` as devDependencies and run `pnpm install && pnpm run bundle`.

> Note: no model ships in the package — the default
> `onnx-community/whisper-small` is downloaded from the Hugging Face Hub into
> `<dshHome>/voice/models` on first use, keeping the repo and npm tarball small.

## 3. Tag the repository with `dsh-plugin`

On GitHub, open the repository → **Settings** → **Topics** (or add the topic at
repo creation) and enter:

```text
dsh-plugin
```

The plugin then appears at https://github.com/topics/dsh-plugin, matching the
discoverability guidance in the DeepSeek Harness README.

## 4. Publish to npm (optional but recommended)

```sh
npm login
npm publish --access public
```

Then users install it directly:

```sh
npm install @deepseek-ai/dsh-voice
```

If publishing under your own scope, change `name` in `package.json` (e.g.
`@<you>/dsh-voice`) and update the `repository`/`exports` references accordingly.

## Verification checklist

- [ ] `git subtree split` produced a clean standalone tree
- [ ] `workspace:` ranges replaced with published versions
- [ ] `pnpm install && pnpm run bundle` succeeds in the standalone repo
- [ ] Repository has the `dsh-plugin` topic and shows on the topic page
- [ ] `npm publish` succeeded and `npm install @deepseek-ai/dsh-voice` works
