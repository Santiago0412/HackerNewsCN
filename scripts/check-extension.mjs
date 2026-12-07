import { readFile, access, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BROWSERS, PROJECT_ROOT, createManifest } from "./extension-manifest.mjs";

let referencedCount = 0;
for (const browser of BROWSERS) {
  const manifest = await createManifest(browser);
  if (manifest.manifest_version !== 3) throw new Error("manifest must use version 3");
  if (manifest.default_locale) {
    const localeDirectories = (await readdir(new URL("_locales", PROJECT_ROOT), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    if (!localeDirectories.includes(manifest.default_locale)) throw new Error("default_locale must have a matching _locales directory");
    for (const locale of localeDirectories) JSON.parse(await readFile(new URL(`_locales/${locale}/messages.json`, PROJECT_ROOT), "utf8"));
  }
  const referenced = [
    manifest.background?.service_worker,
    ...(manifest.background?.scripts || []),
    manifest.action.default_popup,
    manifest.side_panel?.default_path,
    manifest.sidebar_action?.default_panel,
    manifest.options_page,
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action.default_icon || {}),
    ...manifest.content_scripts.flatMap((item) => [...item.js, ...item.css])
  ].filter(Boolean);
  await Promise.all(referenced.map((path) => access(new URL(path, PROJECT_ROOT))));
  referencedCount += referenced.length;
}

const files = [
  "src/background.js", "src/content.js", "src/options.js", "src/popup.js",
  "src/lib/cache.js", "src/lib/providers.js", "src/lib/settings.js", "src/lib/install-id.js", "src/lib/article.js", "src/lib/library.js", "src/lib/ui-i18n.js",
  "worker/src/index.js", "worker/src/gateway.js", "worker/src/pricing.js",
  "src/lib/browser.js", "scripts/extension-manifest.mjs", "scripts/build-extension.mjs", "scripts/pack-extension.mjs"
];
for (const file of files) {
  if (file.startsWith("src/")) {
    const source = await readFile(new URL(file, PROJECT_ROOT), "utf8");
    if (/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|\bdocument\s*\.\s*(?:write|writeln)\s*\(/.test(source)) {
      throw new Error(`${file} must use DOM construction and textContent instead of HTML injection APIs`);
    }
  }
  const result = spawnSync(process.execPath, ["--check", fileURLToPath(new URL(file, PROJECT_ROOT))], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${file} syntax error:\n${result.stderr}`);
}
console.log(`Extension check passed: ${BROWSERS.join(" + ")}, ${referencedCount} referenced assets, ${files.length} JavaScript files.`);
