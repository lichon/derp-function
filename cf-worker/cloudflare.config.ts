import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "derp",
		compatibilityDate: "2026-12-01",
		entrypoint: "src/index.ts",
		env: {
			RELAY: bindings.durableObject({
				/**
				 * cf migrate: `RELAY` binds to `DerpRelay`, which this Worker exports. Use `exports.DerpRelay` from `cloudflare:workers` (or `ctx.exports.DerpRelay`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `RELAY` from `worker.env`.
				 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
				 */
				worker: "derp",
				exportName: "DerpRelay",
			}),
		},
		exports: {
			DerpRelay: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
