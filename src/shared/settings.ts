export const ENABLED_SETTING = "viewerEnabled";

export async function getViewerEnabled(): Promise<boolean> {
  const settings = await chrome.storage.sync.get({ [ENABLED_SETTING]: true });
  return Boolean(settings[ENABLED_SETTING] ?? true);
}

export async function setViewerEnabled(enabled: boolean): Promise<void> {
  await chrome.storage.sync.set({ [ENABLED_SETTING]: enabled });
}

export function onViewerEnabledChanged(listener: (enabled: boolean) => void): () => void {
  const handleChanged = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ): void => {
    if (areaName !== "sync" || !(ENABLED_SETTING in changes)) return;
    listener(Boolean(changes[ENABLED_SETTING].newValue ?? true));
  };
  chrome.storage.onChanged.addListener(handleChanged);
  return () => chrome.storage.onChanged.removeListener(handleChanged);
}
