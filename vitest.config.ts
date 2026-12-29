import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		include: ["tests/**/*.test.ts"],
		testTimeout: 30000,
		// The MCP library imports cloudflare:workers itself: bundle it here, so the alias below applies
		// (tests/mcpSessions.test.ts runs the installed library)
		server: { deps: { inline: [/node_modules\/agents\//, /partyserver/, /partysocket/] } },
	},
	resolve: {
		alias: {
			algosdk: "algosdk",
			// The Workers runtime module, which Node lacks (src/oauth-provider.ts, src/pending-logins.ts)
			"cloudflare:workers": fileURLToPath(
				new URL("./tests/stubs/cloudflare-workers.ts", import.meta.url),
			),
		},
	},
});
