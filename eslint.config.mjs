import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
	globalIgnores(["node_modules", "dist", "main.js", "esbuild.config.mjs"]),
	...obsidianmd.configs.recommended,
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ["eslint.config.mjs"],
				},
			},
		},
		rules: {
			"obsidianmd/ui/sentence-case": [
				"error",
				{
					brands: ["PlainSync", "Obsidian", "GitHub"],
					acronyms: ["URL", "HTTP", "HTTPS", "SHA", "UUID", "LAN", "ID", "API"],
					enforceCamelCaseLower: true,
				},
			],
		},
	},
	{
		files: ["tests/**/*.ts"],
		rules: {
			"import/no-nodejs-modules": "off",
			"obsidianmd/no-nodejs-modules": "off",
			"obsidianmd/hardcoded-config-path": "off",
			"obsidianmd/prefer-window-timers": "off",
		},
	},
]);
