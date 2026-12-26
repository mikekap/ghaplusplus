import { getViewerEnabled, setViewerEnabled } from "./shared/settings";

function requiredElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`GHA++ popup is missing ${selector}`);
  return element;
}

const toggle = requiredElement<HTMLButtonElement>("#toggle");
toggle.disabled = true;

function render(enabled: boolean): void {
  toggle.textContent = enabled ? "Disable GHA++" : "Enable GHA++";
}

toggle.addEventListener("click", async () => {
  toggle.disabled = true;
  try {
    const nextEnabled = !(await getViewerEnabled());
    await setViewerEnabled(nextEnabled);
    render(nextEnabled);
  } finally {
    toggle.disabled = false;
  }
});

void getViewerEnabled().then((enabled) => {
  render(enabled);
  toggle.disabled = false;
});
