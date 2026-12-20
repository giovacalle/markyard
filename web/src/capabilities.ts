import { createContext, useContext } from "react";

export type VaultBackend = "drive" | "s3";

export interface VaultCapabilities {
  readonly revisions: boolean;
  readonly thumbnails: boolean;
  readonly fullTextSearch: boolean;
  readonly tags: boolean;
  readonly trash: boolean;
  readonly changes: "delta" | "snapshot";
}

/**
 * Fallback used when `GET /api/session` omits `capabilities` (an older BFF or a cached offline
 * session). Offline cached sessions do not yet persist capabilities (`localCache.ts`), so a
 * non-Drive backend must persist them before relying on this all-true default.
 */
export const DEFAULT_CAPABILITIES: VaultCapabilities = {
  revisions: true,
  thumbnails: true,
  fullTextSearch: true,
  tags: true,
  trash: true,
  changes: "delta",
};

export function capabilitiesOf(
  session: { capabilities?: VaultCapabilities } | null | undefined,
): VaultCapabilities {
  return session?.capabilities ?? DEFAULT_CAPABILITIES;
}

/** Whether UI copy should name Google Drive (`true` for `"drive"` or when `backend` is omitted). */
export function usesDriveWording(backend?: VaultBackend): boolean {
  return backend === undefined || backend === "drive";
}

export const BackendContext = createContext<VaultBackend | undefined>(undefined);

export function useBackend(): VaultBackend | undefined {
  return useContext(BackendContext);
}

export const CapabilitiesContext = createContext<VaultCapabilities>(DEFAULT_CAPABILITIES);

export function useCapabilities(): VaultCapabilities {
  return useContext(CapabilitiesContext);
}
