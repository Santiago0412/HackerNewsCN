import { readFile } from "node:fs/promises";

export const PROJECT_ROOT = new URL("../", import.meta.url);
export const BROWSERS = ["chrome", "firefox"];

export async function createManifest(browser) {
  if (!BROWSERS.includes(browser)) throw new Error(`Unsupported browser: ${browser}`);
  const manifest = JSON.parse(await readFile(new URL("manifest.json", PROJECT_ROOT), "utf8"));
  if (browser === "firefox") {
    delete manifest.minimum_chrome_version;
    manifest.permissions = manifest.permissions.filter((permission) => permission !== "sidePanel");
    manifest.background = { scripts: [manifest.background.service_worker], type: "module" };
    manifest.sidebar_action = {
      default_title: manifest.action.default_title,
      default_icon: manifest.action.default_icon,
      default_panel: manifest.side_panel.default_path,
      open_at_install: false
    };
    delete manifest.side_panel;
    manifest.browser_specific_settings = {
      gecko: {
        id: "hacker-news-ai-reader@hncn",
        strict_min_version: "140.0",
        data_collection_permissions: {
          required: ["websiteContent", "personalCommunications", "bookmarksInfo", "authenticationInfo"]
        }
      }
    };
  }
  return manifest;
}
