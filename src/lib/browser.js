export const extensionApi = globalThis.browser ?? globalThis.chrome;

export function configureSidebar(api = extensionApi) {
  if (api.sidePanel?.setPanelBehavior) {
    return api.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  }
  if (api.sidebarAction?.open) {
    api.action.onClicked.addListener(() => api.sidebarAction.open().catch(() => {}));
  }
  return Promise.resolve();
}

export function restrictStorageAccess(api = extensionApi) {
  return api.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }) ?? Promise.resolve();
}
