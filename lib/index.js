// dsh-plugin-manager — host half.
//
// A dual-face bundle plugin: this file is the HOST half (a Cordis plugin that
// provides the `pluginManager` service and registers it into the Typert
// gateway so the browser can call it over /api); `lib/client.js` is the
// BROWSER half (the Web Settings tab).
//
// The remote surface is registered through the PUBLIC runtime API
// `ctx.typert.remotes.register(...)` with `src-json` codecs, so this file
// needs no `@Remote` decorators and no `@deepseek-ai/dsh-typert-protocol`
// import — which keeps it free of the module-private marker state that would
// otherwise break when the plugin resolves its own copy of a package.

import yaml from "js-yaml";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = "dsh";
const NPM_REGISTRY = "https://registry.npmjs.org";
const PATCH_FILENAME = "cordis.patch.yml";

// The entry-list YAML dialect (`!!js` expressions) — inlined from
// @deepseek-ai/cordis-plugin-include so the plugin has no @deepseek-ai peer
// dependency (and no separate-copy hazard). Byte-compatible with the host's
// own schema: same tag name, node shape ({ __jsExpr }), and predicate.
const entryListSchema = yaml.JSON_SCHEMA.extend(
  new yaml.Type("tag:yaml.org,2002:js", {
    kind: "scalar",
    resolve: (data) => typeof data === "string",
    construct: (data) => ({ __jsExpr: data }),
    predicate: (data) => data instanceof Object && "__jsExpr" in data,
    represent: (data) => data["__jsExpr"],
  })
);

// ── filesystem / manifest helpers ──────────────────────────────────────────

/** Absolute filesystem path of the profile directory this tree runs under. */
function profileDirOf(ctx) {
  const base = ctx.baseUrl ?? ctx.loader?.ctx?.baseUrl;
  if (typeof base === "string" && base.length > 0) {
    try {
      const url = base.endsWith("/") ? base : base + "/";
      const path = fileURLToPath(url);
      if (existsSync(path)) return path;
    } catch {
      /* fall through */
    }
  }
  try {
    const include = ctx.loader?.resolve("include");
    const configPath = include?.options?.config?.path;
    if (typeof configPath === "string") {
      const dir = dirname(fileURLToPath(configPath));
      if (existsSync(dir)) return dir;
    }
  } catch {
    /* fall through */
  }
  throw new Error("dsh-plugin-manager: 无法定位 profile 目录（ctx.baseUrl 不可用）");
}

function readManifest(profileDir) {
  const path = join(profileDir, "package.json");
  if (!existsSync(path)) throw new Error(`profile 缺少 package.json：${profileDir}`);
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeManifest(profileDir, manifest) {
  writeFileSync(join(profileDir, "package.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
}

/** Resolve an installed dependency package directory from the profile anchor. */
function dependencyDir(packageName, profileDir) {
  const req = createRequire(join(profileDir, "package.json"));
  for (const searchPath of req.resolve.paths(packageName) ?? []) {
    const candidate = join(searchPath, packageName);
    if (existsSync(join(candidate, "package.json"))) return candidate;
  }
  return void 0;
}

/** Whether an installed dependency declares `dsh.bundle` (i.e. is a bundle layer). */
function dependencyExportsPatch(packageName, profileDir) {
  const dir = dependencyDir(packageName, profileDir);
  if (!dir) return false;
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).dsh?.bundle?.patch !== void 0;
  } catch {
    return false;
  }
}

/**
 * Reconcile `dsh.profile.bundles` against the installed dependency state — the
 * same rule `dsh plugin` uses: a dependency that declares `dsh.bundle` joins
 * the layer stack; a removed (or now bundle-less) one leaves it. In-box
 * bundles are never touched because they are not dependencies.
 */
function reconcilePlugins(before, profileDir) {
  const after = readManifest(profileDir);
  const beforeDeps = new Set(Object.keys(before.dependencies ?? {}));
  const dependencies = Object.keys(after.dependencies ?? {});
  const plugins = after.dsh?.profile?.bundles ?? [];
  let changed = false;

  for (const packageName of dependencies) {
    const isBundle = dependencyExportsPatch(packageName, profileDir);
    if (isBundle && !plugins.includes(packageName)) {
      plugins.push(packageName);
      changed = true;
    }
  }
  const dependencySet = new Set(dependencies);
  for (const packageName of [...plugins]) {
    const wasDependency = beforeDeps.has(packageName) || dependencySet.has(packageName);
    const stillBundle = dependencySet.has(packageName) && dependencyExportsPatch(packageName, profileDir);
    if (wasDependency && !stillBundle) {
      plugins.splice(plugins.indexOf(packageName), 1);
      changed = true;
    }
  }
  if (!changed) return;
  after.dsh = { ...after.dsh, profile: { ...after.dsh?.profile, bundles: plugins } };
  writeManifest(profileDir, after);
}

/** Run pnpm in the profile directory and resolve with { code, stdout, stderr }. */
function runPnpm(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn("pnpm", args, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      if (error.code === "ENOENT") reject(new Error("未在 PATH 中找到 pnpm —— 请先安装 pnpm，才能在 WebUI 里管理插件"));
      else reject(error);
    });
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** Validate a user-supplied install spec (spawn passes args literally — no shell). */
function assertSafeSpec(spec) {
  const s = String(spec).trim();
  if (s.length === 0) throw new Error("安装参数不能为空");
  if (s.startsWith("-")) throw new Error(`安装参数 ${JSON.stringify(s)} 不能以 '-' 开头（会被当作 pnpm 参数）`);
  if (/^(\.{1,2})([/\\]|$)/.test(s)) throw new Error(`WebUI 不支持相对路径 ${JSON.stringify(s)}；请用绝对路径或 npm 包名`);
  if (/\s/.test(s)) throw new Error(`安装参数 ${JSON.stringify(s)} 不能包含空白字符`);
  return s;
}

/** Read the profile's user patch layer as a plain entry array ([] when absent). */
function readUserPatches(profileDir) {
  const patchPath = join(profileDir, PATCH_FILENAME);
  if (!existsSync(patchPath)) return { patchPath, entries: [] };
  const text = readFileSync(patchPath, "utf8").trim();
  if (text.length === 0) return { patchPath, entries: [] };
  try {
    const parsed = yaml.load(text, { schema: entryListSchema });
    return { patchPath, entries: Array.isArray(parsed) ? parsed : [] };
  } catch (cause) {
    throw new Error(`dsh-plugin-manager: 解析 ${patchPath} 失败：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

function writeUserPatches(profileDir, entries) {
  const patchPath = join(profileDir, PATCH_FILENAME);
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(patchPath, entries.length === 0 ? "[]\n" : yaml.dump(entries, { schema: entryListSchema, lineWidth: -1, noRefs: true }), "utf8");
  return patchPath;
}

const FIBER_PHASE = { 0: "pending", 1: "loading", 2: "active", 3: "failed", 4: null, 5: "unloading" };

// ── plugin body ────────────────────────────────────────────────────────────

export const name = "plugin-manager";
export const inject = ["loader", "typert"];

/** Register this package's remote surface into the Typert gateway (src-json codecs). */
function registerRemotes(ctx) {
  const descriptors = [
    {
      id: "dsh-plugin-manager#pluginManager/list",
      service: "pluginManager",
      namespace: "pluginManager",
      method: "list",
      invocation: { kind: "direct" },
      parameters: [],
      result: { mode: "src-json" },
    },
    {
      id: "dsh-plugin-manager#pluginManager/search",
      service: "pluginManager",
      namespace: "pluginManager",
      method: "search",
      invocation: { kind: "direct" },
      parameters: [
        { name: "query", wire: "query", source: "json", codec: { mode: "src-json" } },
        { name: "scope", wire: "scope", source: "json", codec: { mode: "src-json" } },
      ],
      result: { mode: "src-json" },
    },
    {
      id: "dsh-plugin-manager#pluginManager/install",
      service: "pluginManager",
      namespace: "pluginManager",
      method: "install",
      invocation: { kind: "direct" },
      parameters: [{ name: "spec", wire: "spec", source: "json", codec: { mode: "src-json" } }],
      result: { mode: "src-json" },
    },
    {
      id: "dsh-plugin-manager#pluginManager/uninstall",
      service: "pluginManager",
      namespace: "pluginManager",
      method: "uninstall",
      invocation: { kind: "direct" },
      parameters: [{ name: "name", wire: "name", source: "json", codec: { mode: "src-json" } }],
      result: { mode: "src-json" },
    },
    {
      id: "dsh-plugin-manager#pluginManager/setEnabled",
      service: "pluginManager",
      namespace: "pluginManager",
      method: "setEnabled",
      invocation: { kind: "direct" },
      parameters: [
        { name: "entryId", wire: "entryId", source: "json", codec: { mode: "src-json" } },
        { name: "enabled", wire: "enabled", source: "json", codec: { mode: "src-json" } },
      ],
      result: { mode: "src-json" },
    },
  ];
  ctx.typert.register({
    package: "dsh-plugin-manager",
    face: "host",
    schemas: [],
    invocations: descriptors,
    model: { services: [], events: [], objects: [] },
  });
}

export function apply(ctx) {
  const service = {
    /** Installed + loaded plugin state, for the management tab. */
    list() {
      const profileDir = profileDirOf(ctx);
      const manifest = readManifest(profileDir);
      const entries = [];
      for (const entry of ctx.loader.entries()) {
        if (entry.options.group) continue;
        entries.push({
          entryId: entry.id,
          patchId: entry.options.id,
          moduleName: entry.options.name,
          enabled: !entry.disabled,
          phase: entry.fiber === void 0 ? null : (FIBER_PHASE[entry.fiber.state] ?? null),
        });
      }
      return {
        profileName: basename(profileDir),
        profileDir,
        bundles: manifest.dsh?.profile?.bundles ?? [],
        dependencies: manifest.dependencies ?? {},
        entries,
      };
    },

    /** Search the npm registry for packages that declare a `dsh` manifest. */
    async search(query, scope) {
      const q = String(query ?? "").trim();
      if (q.length === 0) throw new Error("搜索关键词不能为空");
      const results = await searchRegistry(q, scope);
      // Discoverability fallback: when an unscoped query surfaces nothing,
      // retry inside the official @deepseek-ai scope, where the dsh-* packages live.
      if (results.length === 0 && (!scope || scope.length === 0)) {
        const scoped = await searchRegistry(q, "deepseek-ai");
        return { query: q, scope: "deepseek-ai", results: scoped };
      }
      return { query: q, results };
    },

    /** Install one package into the profile and reconcile bundle layers. */
    async install(spec) {
      const profileDir = profileDirOf(ctx);
      const safeSpec = assertSafeSpec(spec);
      if (!existsSync(join(profileDir, "package.json"))) {
        throw new Error(`profile ${JSON.stringify(basename(profileDir))} 缺少 package.json；请先用 dsh 启动一次`);
      }
      const before = readManifest(profileDir);
      const beforeDeps = new Set(Object.keys(before.dependencies ?? {}));
      const result = await runPnpm(["add", safeSpec], profileDir);
      if (result.code !== 0) {
        throw new Error(`pnpm add ${safeSpec} 失败（退出码 ${result.code}）\n${result.stderr || result.stdout}`.trim());
      }
      reconcilePlugins(before, profileDir);
      const after = readManifest(profileDir);
      const added = Object.keys(after.dependencies ?? {}).filter((pkgName) => !beforeDeps.has(pkgName));
      const restartNeeded = added.some((pkgName) => dependencyExportsPatch(pkgName, profileDir));
      return {
        added,
        bundles: after.dsh?.profile?.bundles ?? [],
        restartNeeded,
      };
    },

    /** Remove one installed dependency and reconcile bundle layers. */
    async uninstall(name) {
      const profileDir = profileDirOf(ctx);
      const safeName = String(name ?? "").trim();
      if (safeName.length === 0) throw new Error("包名不能为空");
      if (/[^A-Za-z0-9@._~/-]/.test(safeName) || safeName.startsWith("-")) {
        throw new Error(`无效的包名 ${JSON.stringify(safeName)}`);
      }
      const before = readManifest(profileDir);
      const wasBundle = dependencyExportsPatch(safeName, profileDir);
      const result = await runPnpm(["remove", safeName], profileDir);
      if (result.code !== 0) {
        throw new Error(`pnpm remove ${safeName} 失败（退出码 ${result.code}）\n${result.stderr || result.stdout}`.trim());
      }
      reconcilePlugins(before, profileDir);
      const after = readManifest(profileDir);
      return {
        removed: safeName,
        bundles: after.dsh?.profile?.bundles ?? [],
        restartNeeded: wasBundle,
      };
    },

    /**
     * Enable or disable one loader row by writing the user patch layer
     * (cordis.patch.yml), which hot-reloads on long-lived surfaces.
     * @param entryId - a row's local id (`patchId` from list()).
     */
    setEnabled(entryId, enabled) {
      const profileDir = profileDirOf(ctx);
      const id = String(entryId ?? "").trim();
      if (id.length === 0) throw new Error("行 id 不能为空");
      const { entries } = readUserPatches(profileDir);
      const next = entries.filter((patch) => !(patch && typeof patch === "object" && patch.id === id));
      // Always write an explicit `disabled` value so "enable" also overrides a
      // base-layer `disabled: true` (last patch layer wins per row).
      next.push({ id, disabled: !enabled });
      const patchPath = writeUserPatches(profileDir, next);
      return { entryId: id, enabled: Boolean(enabled), patchPath };
    },
  };

  // The Typert gateway requires every dispatched service to carry a visible
  // `typertRemote` binding (the same shape TypertRemoteService installs). It is
  // a plain frozen object — no module-private state — so set it directly.
  Object.defineProperty(service, "typertRemote", {
    value: Object.freeze({ service, serviceKey: "pluginManager", namespace: "pluginManager" }),
    enumerable: false,
  });
  ctx.provide("pluginManager", service);
  registerRemotes(ctx);
}

// ── npm registry manifest cache ────────────────────────────────────────────

const kindCache = new Map();

/** Fetch-and-cache whether an npm package declares `dsh.bundle`/`dsh.client`. */
async function dshKind(pkgName) {
  const cached = kindCache.get(pkgName);
  if (cached !== void 0) return cached;
  let kind = "none";
  try {
    const response = await fetch(`${NPM_REGISTRY}/${encodeURIComponent(pkgName)}/latest`, {
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) {
      const manifest = await response.json();
      const dsh = manifest?.dsh;
      if (dsh?.bundle?.patch) kind = "bundle";
      else if (dsh?.client) kind = "client";
      else if (dsh) kind = "dsh";
    }
  } catch {
    kind = "unknown";
  }
  kindCache.set(pkgName, kind);
  return kind;
}

/** Run one npm registry search and keep only packages declaring a `dsh` manifest. */
async function searchRegistry(q, scope) {
  let text = q;
  if (scope && scope.length > 0) text = `${q} scope:${scope}`;
  const url = `${NPM_REGISTRY}/-/v1/search?text=${encodeURIComponent(text)}&size=16`;
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`npm 搜索失败：HTTP ${response.status}`);
  const data = await response.json();
  const candidates = (data.objects ?? []).map((o) => o.package ?? {}).slice(0, 10);
  const results = await Promise.all(
    candidates.map(async (pkg) => {
      const pkgName = pkg.name;
      if (!pkgName) return null;
      const kind = await dshKind(pkgName);
      if (kind === "none") return null;
      return {
        name: pkgName,
        version: pkg.version ?? null,
        description: pkg.description ?? "",
        dshKind: kind,
        repository: pkg.links?.repository ?? null,
      };
    })
  );
  return results.filter(Boolean);
}

export default { name, inject, apply };
