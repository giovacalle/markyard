import { lazyDialog, lazyPanel } from "./lazyView";

// Every module imported here is listed in OFFLINE_LAZY_MODULES (`sw-source.ts`), so it opens offline.
export const TasksView = lazyPanel("tasks", () => import("./TasksView").then((m) => m.TasksView));
export const AttachmentsView = lazyPanel("attachments", () =>
  import("./AttachmentsView").then((m) => m.AttachmentsView),
);
export const VaultOnboarding = lazyPanel("the vault picker", () =>
  import("./VaultPickerDialog").then((m) => m.VaultOnboarding),
);
export const VaultPickerDialog = lazyDialog("the vault picker", () =>
  import("./VaultPickerDialog").then((m) => m.VaultPickerDialog),
);
export const SettingsDialog = lazyDialog("settings", () =>
  import("./SettingsDialog").then((m) => m.SettingsDialog),
);
export const NewFromTemplateDialog = lazyDialog("templates", () =>
  import("./NewFromTemplateDialog").then((m) => m.NewFromTemplateDialog),
);

/**
 * Loads every view a signed-in user can open. A page left open across a deploy would otherwise
 * ask for chunks that the new service worker has already dropped.
 */
export async function preloadViews(): Promise<void> {
  await Promise.allSettled(
    [TasksView, AttachmentsView, VaultPickerDialog, SettingsDialog, NewFromTemplateDialog].map(
      (view) => view.preload(),
    ),
  );
}
