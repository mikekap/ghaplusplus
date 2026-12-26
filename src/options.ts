import { getViewerEnabled, onViewerEnabledChanged, setViewerEnabled } from "./shared/settings";

function requiredElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`GHA++ options page is missing ${selector}`);
  return element;
}

const checkbox = requiredElement<HTMLInputElement>("#viewer-enabled");
const statusElement = requiredElement<HTMLElement>("#status");

async function load(): Promise<void> {
  checkbox.checked = await getViewerEnabled();
}

checkbox.addEventListener("change", async () => {
  await setViewerEnabled(checkbox.checked);
  statusElement.textContent = "Saved.";
});

onViewerEnabledChanged((enabled) => {
  checkbox.checked = enabled;
});

void load();
