import { onlineManager } from "@tanstack/react-query";
import { act } from "@testing-library/react";

/**
 * Sets what `navigator.onLine` answers, without the browser events of a real change.
 * `test-setup.ts` calls `resetOnline` after every test.
 */
export function setOnline(online: boolean): void {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: online });
}

/** Goes online or offline as the browser does: `navigator.onLine` changes and the event fires. */
export function changeConnection(online: boolean): void {
  setOnline(online);
  act(() => {
    onlineManager.setOnline(online);
    window.dispatchEvent(new Event(online ? "online" : "offline"));
  });
}

export function resetOnline(): void {
  Reflect.deleteProperty(navigator, "onLine");
  onlineManager.setOnline(true);
}
