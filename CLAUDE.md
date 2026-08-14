# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A dual-face plugin for DeepSeek Harness (dsh): a WebUI plugin manager that lets the browser search the npm registry, install, enable/disable, and uninstall profile plugins, replacing the `dsh plugin` CLI. One package is simultaneously a **bundle** plugin (host half) and a **client** plugin (browser half), declared via the `dsh` field in `package.json`.

## Commands

```sh
npm install                                   # js-yaml only; peer deps are host-provided
node --check lib/index.js && node --check lib/client.js   # the only "test"/syntax gate
```

No build step, no linter, no test suite. Everything is hand-written plain ESM / hand-written module bundle.

### Dev workflow (hot reload)

```sh
dsh plugin --profile web add .    # or add link:$PWD — soft-links source into the profile
```

- Editing `lib/client.js` → hot-reloads into the browser automatically (`dsh-client-hmr`, 500ms stat-poll → SSE), no refresh needed — but only when installed via `link:`.
- Editing `lib/index.js` → requires restarting `dsh web`.
- Any bundle install/uninstall → requires restarting `dsh web` (`dsh.profile.bundles` is resolved at startup).
- `file:` install copies the package into the profile; edits to the source dir no longer apply.

## Architecture

Two halves talk over RPC through the host's `/api` channel:

- `lib/index.js` — **host half** (Cordis plugin). `apply(ctx)` provides the `pluginManager` service with five methods: `list`, `search`, `install`, `uninstall`, `setEnabled`. It shells out to `pnpm add/remove` in the profile directory, reconciles `dsh.profile.bundles` in the profile's `package.json` (a dependency declaring `dsh.bundle.patch` joins the bundle layer — same rule as `dsh plugin`), and writes `cordis.patch.yml` for enable/disable (last patch layer wins per row, so `disabled: false` can override a base-layer disable).
- `lib/client.js` — **browser half**. A hand-written `window.__ModuleLoader__.load({...})` bundle (no build tools, `React.createElement` style) that registers a Settings → Plugins tab. Calls the host via `ctx.connection.rpc.call("/api", "pluginManager/<method>", { args })`.

`cordis.patch.yml` inserts the single row `id: plugin-manager, name: dsh-plugin-manager` that loads both halves.

### Critical constraints

- **Never use `@Remote` decorators or import `@deepseek-ai/dsh-typert-protocol`.** The remote surface is registered with the public runtime API `ctx.typert.register({...})` using `src-json` codecs, plus a hand-set frozen `typertRemote` property on the service object. `@Remote` stores markers in a module-private WeakMap, which breaks when the plugin resolves its own copy of the package (dual-dependency problem) — this was a real past bug.
- **Keep `@deepseek-ai/*` out of `dependencies`.** The `entryListSchema` YAML dialect is deliberately inlined (byte-compatible: same `!!js` tag, `{ __jsExpr }` shape, predicate) instead of importing `@deepseek-ai/cordis-plugin-include`, to avoid the same dual-copy hazard. `package.json` `dsh.client.inject` lists host-provided modules for the browser half.
- **Security invariants on install** (RPC is loopback-only but still untrusted input): `spawn` with array args (never a shell), reject specs starting with `-`, reject relative paths, reject whitespace; uninstall validates the package-name charset.
- The profile directory is located via `ctx.baseUrl` (fallback: the include plugin's config path) — there is no hardcoded profile path.

### UI language

UI strings are Chinese-only by design: only a `zh` dictionary is registered (`ctx.locale.register`), with no `en` fallback — the user explicitly asked for hardcoded Chinese. Host-side error messages are also Chinese.

## dsh plugin model (context for changes)

- Bundle layers (`dsh.profile.bundles`) are resolved at startup — install/uninstall only edits the manifest + node_modules and returns `restartNeeded`; the UI must keep surfacing that.
- A plain dependency does not load by itself; it needs a row in `cordis.patch.yml` or a bundle referencing it.
- Enable/disable writes the *user* patch layer by row id and hot-reloads; it targets the first row with a matching id.
- Search hits `https://registry.npmjs.org/-/v1/search`, filters to packages declaring a `dsh` manifest (kind cached per package), and falls back to `scope:deepseek-ai` when an unscoped query returns nothing.
