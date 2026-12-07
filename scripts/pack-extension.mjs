import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildExtension, selectedBrowsers } from "./build-extension.mjs";
import { PROJECT_ROOT } from "./extension-manifest.mjs";

for (const browser of selectedBrowsers(process.argv[2])) {
  const directory = await buildExtension(browser);
  const filename = browser === "chrome" ? "hncn-extension.zip" : "hncn-firefox-extension.zip";
  const archive = new URL(filename, PROJECT_ROOT);
  await rm(archive, { force: true });
  const result = spawnSync("zip", ["-rq", fileURLToPath(archive), "manifest.json", "src", "assets", "_locales"], {
    cwd: fileURLToPath(directory), stdio: "inherit"
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Failed to pack ${browser} (${result.status})`);
  console.log(`Packed ${filename}`);
}
