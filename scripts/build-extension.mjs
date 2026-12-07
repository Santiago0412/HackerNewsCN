import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BROWSERS, PROJECT_ROOT, createManifest } from "./extension-manifest.mjs";

export async function buildExtension(browser) {
  const manifest = await createManifest(browser);
  const destination = new URL(`dist/${browser}/`, PROJECT_ROOT);
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  for (const directory of ["src", "assets", "_locales"]) {
    await cp(new URL(directory, PROJECT_ROOT), new URL(directory, destination), {
      recursive: true,
      filter: (source) => !source.endsWith(".DS_Store")
    });
  }
  await writeFile(new URL("manifest.json", destination), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Built ${browser}: ${fileURLToPath(destination)}`);
  return destination;
}

export function selectedBrowsers(target = "all") {
  if (target === "all") return BROWSERS;
  if (BROWSERS.includes(target)) return [target];
  throw new Error(`Unsupported browser: ${target}. Use chrome, firefox or all.`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  for (const browser of selectedBrowsers(process.argv[2])) await buildExtension(browser);
}
