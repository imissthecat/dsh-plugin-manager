window.__ModuleLoader__.load({
	id: "dsh-plugin-manager",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let React = require("react");
		let { useState, useEffect, useCallback } = React;

		const inject = ["slots", "locale", "connection"];
		const NS = "settings.pluginManager";

		const zh = {
			tab: "插件管理",
			refresh: "刷新",
			installTitle: "安装",
			installPlaceholder: "npm 包名 / 版本 / git 地址 / 绝对路径，例如 @deepseek-ai/dsh-xxx",
			installHint: "bundle（声明 dsh.bundle）安装后成为 profile 层，需重启 dsh 生效。",
			searchPlaceholder: "搜索 npm 仓库中的 dsh 插件…",
			search: "搜索",
			noResults: "没有匹配的 dsh 插件。",
			loadedPlugins: "已加载插件",
			noEntries: "没有已加载的行。",
			enabled: "已启用",
			disabled: "已停用",
			disable: "停用",
			enable: "启用",
			installedPackages: "已安装包与 bundle 层",
			noPackages: "没有安装独立包。",
			uninstall: "卸载",
			installedPrefix: "已安装",
			uninstalledPrefix: "已卸载",
			restartNote: "（bundle 层，需重启 dsh 生效）",
			plainDepNote: "（普通依赖：需在 cordis.patch.yml 加行或用 bundle 引用后才会加载）",
			removedRestartNote: "（bundle 层，重启前仍驻留）",
			profileLabel: "profile：",
		};

		// 强制中文：只注册 zh 字典，不做 en 跟随（用户要求硬写中文）。
		// ── tiny styling helpers (reuse the app's CSS variables) ──────────────
		const palette = {
			border: "1px solid var(--dsw-alias-border-l2)",
			card: "var(--dsw-alias-bg-layer-3)",
			text: "var(--dsw-alias-label-primary)",
			secondary: "var(--dsw-alias-label-secondary)",
			tertiary: "var(--dsw-alias-label-tertiary)",
			brand: "var(--dsw-alias-state-business-primary)",
			success: "var(--dsw-alias-state-success-primary)",
			error: "var(--dsw-alias-state-error-primary)",
			radius: "10px",
		};

		const sectionStyle = {
			width: "100%",
			maxWidth: 760,
			color: palette.text,
			display: "flex",
			flexDirection: "column",
			gap: 14,
		};

		const cardStyle = {
			border: palette.border,
			background: palette.card,
			borderRadius: palette.radius,
			padding: "12px 14px",
		};

		const rowStyle = {
			display: "flex",
			alignItems: "center",
			justifyContent: "space-between",
			gap: 10,
			flexWrap: "wrap",
		};

		const inputStyle = {
			flex: 1,
			minWidth: 200,
			border: palette.border,
			background: "var(--dsw-alias-bg-layer-1)",
			color: palette.text,
			borderRadius: 8,
			padding: "6px 10px",
			font: "inherit",
			fontSize: 13,
			outline: "none",
		};

		const buttonStyle = {
			appearance: "none",
			font: "inherit",
			cursor: "pointer",
			border: "1px solid transparent",
			borderRadius: 8,
			padding: "6px 14px",
			fontSize: 13,
			background: palette.text,
			color: "var(--dsw-alias-bg-layer-3)",
		};

		const ghostButtonStyle = {
			...buttonStyle,
			border: palette.border,
			color: palette.secondary,
			background: "transparent",
		};

		const badgeStyle = (on) => ({
			fontSize: 11,
			lineHeight: "16px",
			padding: "1px 6px",
			borderRadius: 5,
			background: on
				? "color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent)"
				: "var(--dsw-alias-bg-layer-1)",
			color: on ? palette.success : palette.secondary,
			whiteSpace: "nowrap",
		});

		const mono = {
			fontFamily: "var(--ds-font-family-code)",
			fontSize: 12,
			color: palette.secondary,
			overflowWrap: "anywhere",
		};

		const hint = { color: palette.tertiary, fontSize: 12, lineHeight: "18px" };

		const dotStyle = (phase) => ({
			width: 7,
			height: 7,
			borderRadius: 999,
			flex: "none",
			background:
				phase === "active"
					? palette.success
					: phase === "failed"
						? palette.error
						: phase === "loading"
							? palette.brand
							: palette.tertiary,
		});

		// ── RPC helpers ───────────────────────────────────────────────────────
		const rpc = (ctx, method, args) =>
			ctx.connection.rpc.call("/api", "pluginManager/" + method, { args }, void 0);

		const makeApi = (ctx) => {
			const unwrap = async (promise) => {
				const r = await promise;
				if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
				return r.value;
			};
			return {
				list: () => unwrap(rpc(ctx, "list", {})),
				search: (query) => unwrap(rpc(ctx, "search", { query })),
				install: (spec) => unwrap(rpc(ctx, "install", { spec })),
				uninstall: (name) => unwrap(rpc(ctx, "uninstall", { name })),
				setEnabled: (entryId, enabled) => unwrap(rpc(ctx, "setEnabled", { entryId, enabled })),
			};
		};

		// ── the tab component ─────────────────────────────────────────────────
		function PluginManagerTab({ api, t }) {
			const [installed, setInstalled] = useState(null);
			const [query, setQuery] = useState("");
			const [spec, setSpec] = useState("");
			const [results, setResults] = useState(null);
			const [busy, setBusy] = useState(false);
			const [error, setError] = useState(null);
			const [notice, setNotice] = useState(null);

			const refresh = useCallback(async () => {
				try {
					setInstalled(await api.list());
					setError(null);
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
				}
			}, [api]);

			useEffect(() => {
				refresh();
			}, [refresh]);

			const run = async (fn, done) => {
				setBusy(true);
				setError(null);
				try {
					const value = await fn();
					if (done) done(value);
					await refresh();
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
				} finally {
					setBusy(false);
				}
			};

			const onSearch = () =>
				run(async () => {
					const value = await api.search(query);
					setResults(value.results);
				});

			const onInstall = (target) =>
				run(async () => {
					const value = await api.install(target);
					setSpec("");
					const list = value.added && value.added.length ? value.added.join(", ") : target;
					setNotice(`${t("installedPrefix")} ${list} ${value.restartNeeded ? t("restartNote") : t("plainDepNote")}`);
				});

			const onUninstall = (name) =>
				run(async () => {
					const value = await api.uninstall(name);
					setNotice(`${t("uninstalledPrefix")} ${name} ${value.restartNeeded ? t("removedRestartNote") : ""}`.trim());
				});

			const onToggle = (entryId, enabled) => run(() => api.setEnabled(entryId, enabled));

			const entries = installed && installed.entries ? installed.entries : [];
			const dependencies = installed && installed.dependencies ? installed.dependencies : {};
			const bundles = installed && installed.bundles ? installed.bundles : [];

			return React.createElement(
				"div",
				{ style: sectionStyle },
				React.createElement(
					"div",
					{ style: rowStyle },
					React.createElement("h3", { style: { margin: 0, fontSize: 15, fontWeight: 600 } }, t("tab")),
					React.createElement(
						"span",
						{ style: hint },
						installed ? `${t("profileLabel")} ${installed.profileName}` : ""
					),
					React.createElement(
						"button",
						{ style: ghostButtonStyle, onClick: refresh, disabled: busy },
						t("refresh")
					)
				),
				error ? React.createElement("div", { style: { ...cardStyle, borderColor: palette.error, color: palette.error, fontSize: 13 } }, error) : null,
				notice ? React.createElement("div", { style: { ...cardStyle, fontSize: 13 } }, notice) : null,

				// Install by spec
				React.createElement(
					"div",
					{ style: cardStyle },
					React.createElement("div", { style: { fontWeight: 600, marginBottom: 8, fontSize: 13 } }, t("installTitle")),
					React.createElement(
						"div",
						{ style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" } },
						React.createElement("input", {
							style: inputStyle,
							value: spec,
							placeholder: t("installPlaceholder"),
							onChange: (e) => setSpec(e.target.value),
							onKeyDown: (e) => {
								if (e.key === "Enter" && spec.trim()) onInstall(spec.trim());
							},
						}),
						React.createElement(
							"button",
							{ style: buttonStyle, onClick: () => onInstall(spec.trim()), disabled: busy || !spec.trim() },
							t("installTitle")
						)
					),
					React.createElement("p", { style: { ...hint, margin: "8px 0 0" } }, t("installHint")),
					React.createElement(
						"div",
						{ style: { display: "flex", gap: 8, alignItems: "center", marginTop: 10, flexWrap: "wrap" } },
						React.createElement("input", {
							style: inputStyle,
							value: query,
							placeholder: t("searchPlaceholder"),
							onChange: (e) => setQuery(e.target.value),
							onKeyDown: (e) => {
								if (e.key === "Enter" && query.trim()) onSearch();
							},
						}),
						React.createElement(
							"button",
							{ style: ghostButtonStyle, onClick: onSearch, disabled: busy || !query.trim() },
							t("search")
						)
					),
					results && results.length === 0
						? React.createElement("p", { style: { ...hint, margin: "10px 0 0" } }, t("noResults"))
						: null,
					results && results.length
						? React.createElement(
								"ul",
								{ style: { listStyle: "none", margin: "10px 0 0", padding: 0, display: "flex", flexDirection: "column", gap: 8 } },
								results.map((r) =>
									React.createElement(
										"li",
										{ key: r.name, style: { ...cardStyle, borderColor: "var(--dsw-alias-border-l2)" } },
										React.createElement(
											"div",
											{ style: rowStyle },
											React.createElement(
												"div",
												{ style: { minWidth: 0 } },
												React.createElement("div", { style: { fontWeight: 600, fontSize: 13, overflowWrap: "anywhere" } }, r.name),
												React.createElement("div", { style: hint }, `${r.version ?? ""} · ${r.dshKind}${r.description ? " · " + r.description : ""}`)
											),
											React.createElement(
												"button",
												{ style: buttonStyle, onClick: () => onInstall(r.name), disabled: busy },
												t("installTitle")
											)
										)
									)
								)
							)
						: null
				),

				// Loaded plugins
				React.createElement(
					"div",
					{ style: cardStyle },
					React.createElement("div", { style: { fontWeight: 600, marginBottom: 8, fontSize: 13 } }, `${t("loadedPlugins")} (${entries.length})`),
					entries.length === 0
						? React.createElement("p", { style: hint }, t("noEntries"))
						: React.createElement(
								"div",
								{ style: { display: "flex", flexDirection: "column", gap: 8 } },
								entries.map((entry) =>
									React.createElement(
										"div",
										{ key: entry.entryId, style: rowStyle },
										React.createElement(
											"div",
											{ style: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 } },
											React.createElement("span", { style: dotStyle(entry.phase), title: entry.phase ?? "" }),
											React.createElement("div", { style: { minWidth: 0 } }),
											React.createElement("span", { style: mono }, entry.moduleName || entry.entryId),
											React.createElement("span", { style: badgeStyle(entry.enabled) }, entry.enabled ? t("enabled") : t("disabled"))
										),
										React.createElement(
											"button",
											{
												style: ghostButtonStyle,
												onClick: () => onToggle(entry.patchId, !entry.enabled),
												disabled: busy,
											},
											entry.enabled ? t("disable") : t("enable")
										)
									)
								)
							)
				),

				// Installed packages + bundle layers
				React.createElement(
					"div",
					{ style: cardStyle },
					React.createElement("div", { style: { fontWeight: 600, marginBottom: 8, fontSize: 13 } }, t("installedPackages")),
					Object.keys(dependencies).length === 0 && bundles.length === 0
						? React.createElement("p", { style: hint }, t("noPackages"))
						: null,
					bundles.length
						? React.createElement(
								"div",
								{ style: { display: "flex", flexDirection: "column", gap: 6, marginBottom: 8 } },
								bundles.map((b) =>
									React.createElement(
										"div",
										{ key: b, style: { display: "flex", gap: 8, alignItems: "center" } },
										React.createElement("span", { style: badgeStyle(true) }, "bundle"),
										React.createElement("span", { style: mono }, b)
									)
								)
							)
						: null,
					Object.keys(dependencies).map((name) =>
						React.createElement(
							"div",
							{ key: name, style: { ...rowStyle, paddingTop: 8, borderTop: "1px solid var(--dsw-alias-border-l2)", marginTop: 8 } },
							React.createElement(
								"div",
								{ style: { minWidth: 0 } },
								React.createElement("span", { style: { fontWeight: 600, fontSize: 13, overflowWrap: "anywhere" } }, name),
								React.createElement("div", { style: hint }, dependencies[name])
							),
							React.createElement(
								"button",
								{ style: ghostButtonStyle, onClick: () => onUninstall(name), disabled: busy },
								t("uninstall")
							)
						)
					)
				)
			);
		}

		// ── client plugin body ────────────────────────────────────────────────
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { zh }), "dsh-plugin-manager: dictionaries");
			const t = ctx.locale.bind(NS);
			const api = makeApi(ctx);
			ctx.slots.inject("settings.plugins.tab", () =>
				ctx.slots.register(
					{
						name: "settings.plugins.tab",
						id: "manager",
						order: 20,
						label: () => t("tab"),
						locale: NS,
						inject: () => ({ api }),
					},
					PluginManagerTab
				)
			);
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
