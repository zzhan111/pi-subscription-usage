// Each test/check-*.ts is written as a pi extension: its default export runs the offline check
// (synthetic credentials, mocked fetch, no real accounts). Call each one under node --test.
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));
for (const file of readdirSync(dir).filter((f) => /^check-.*\.ts$/.test(f))) {
	test(file, async () => {
		const mod = await import(pathToFileURL(dir + file).href);
		if (typeof mod.default !== "function") throw new Error(`${file} has no default export to run`);
		await mod.default();
	});
}
