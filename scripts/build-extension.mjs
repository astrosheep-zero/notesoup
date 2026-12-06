import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const projections = [
	["skills/notesoup-guide/SKILL.md", "plugins/claude/skills/notesoup-guide/SKILL.md"],
	["skills/dream/SKILL.md", "plugins/claude/skills/dream/SKILL.md"],
	["playbook.md", "plugins/claude/playbook.md"],
];
for (const [source, projection] of projections) {
	mkdirSync(dirname(projection), { recursive: true });
	copyFileSync(source, projection);
}

for (const host of ["codex", "antigravity"]) {
	await build({
		entryPoints: [`plugins/${host}/src/cli.ts`],
		outfile: `plugins/${host}/dist/${host}/notesoup.js`,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
	});
}

await build({
	entryPoints: ["plugins/claude/src/helper.ts"],
	outfile: "plugins/claude/dist/claude/helper.js",
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
});
