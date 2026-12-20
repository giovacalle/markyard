import { startSandboxRuntime } from "./pluginSandboxRuntime";

const root = document.getElementById("plugin-root");
if (root instanceof HTMLElement && window.parent && window.parent !== window) {
  startSandboxRuntime({
    win: window,
    parent: window.parent,
    root,
  });
}
