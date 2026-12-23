import { useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { VaultDocument } from "./vaultDocuments";
import { vaultDocumentStore } from "./vaultDocumentStore";

const subscribeToNothing = () => () => {};

/**
 * Every listed note with a local copy, kept up to date while `enabled`. `null` until the first read
 * lands.
 */
export function useVaultDocuments(enabled = true): VaultDocument[] | null {
  const store = vaultDocumentStore(useQueryClient());
  return useSyncExternalStore(enabled ? store.subscribe : subscribeToNothing, store.getDocuments);
}
