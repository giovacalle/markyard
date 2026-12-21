import { useState } from "react";
import sandboxVersion from "virtual:plugin-sandbox-version";
import { useSettings } from "../settings";
import { useOnlineStatus } from "../useOnlineStatus";
import { pluginsDisabledByQuery, useUserPluginCatalog } from "../userPlugins";

export const PLUGIN_SANDBOX_PATH = "/plugin-sandbox/";
export const PLUGIN_SANDBOX_SRC = `${PLUGIN_SANDBOX_PATH}?v=${sandboxVersion}`;

/**
 * Warms the browser HTTP cache for the current versioned sandbox URL once per page load while
 * online, using the same opaque-origin iframe navigation shape as real plugin blocks so the
 * entry lands in the same HTTP cache partition.
 */
export function PluginSandboxWarmup() {
  const online = useOnlineStatus();
  const settings = useSettings();
  const catalog = useUserPluginCatalog();
  const [warmed, setWarmed] = useState(false);

  if (warmed || !online || !settings.userPlugins || pluginsDisabledByQuery()) {
    return null;
  }
  if (!catalog.entries.some((entry) => entry.status === "enabled")) {
    return null;
  }

  return (
    <iframe
      src={PLUGIN_SANDBOX_SRC}
      sandbox="allow-scripts"
      title="Plugin sandbox warm-up"
      aria-hidden="true"
      tabIndex={-1}
      hidden
      onLoad={() => setWarmed(true)}
    />
  );
}
