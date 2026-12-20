import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ComponentProps } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { todayNoteName } from "./commandSearch";
import { Preview } from "./components/Preview";
import { SettingsDialog } from "./components/SettingsDialog";
import { getCustomCssSheet, resetCustomCssForTests } from "./customCss";
import { getSettings, resetSettings, updateSettings } from "./settings";
import { resetUserPluginsForTests } from "./userPlugins";
import { getViewPrefs } from "./viewPrefs";

const server = setupServer();
let linkPreviewRequests = 0;

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
  server.events.on("request:start", ({ request }) => {
    if (new URL(request.url).pathname.startsWith("/api/link-preview")) {
      linkPreviewRequests += 1;
    }
  });
});

afterEach(() => {
  server.resetHandlers();
  history.replaceState(null, "", "/");
  linkPreviewRequests = 0;
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";

function node(id: string, name: string, kind: "folder" | "markdown") {
  return { id, name, kind, modifiedTime: MODIFIED };
}

function markdown(text: string, etag: string) {
  return new HttpResponse(text, {
    headers: { "Content-Type": "application/octet-stream", ETag: `"${etag}"` },
  });
}

function vault(
  session: { cloudSync?: boolean; backend?: "drive" | "s3" } = {},
  rootNodes = [node("a-id", "a.md", "markdown")],
) {
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com", ...session })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/root-id/children", () => HttpResponse.json({ nodes: rootNodes })),
    http.get("/api/vault/index", () =>
      HttpResponse.json({
        rootId: "root-id",
        folders: rootNodes
          .filter((n) => n.kind === "folder")
          .map((n) => ({ id: n.id, name: n.name, parentId: "root-id", modifiedTime: MODIFIED })),
        files: [],
        truncated: false,
      }),
    ),
    http.get("/api/files/a-id/content", () => markdown("# Alpha", "e1")),
  );
}

function pressCmdK() {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }),
    );
  });
}

async function openSettingsFromAccount() {
  fireEvent.click(await screen.findByRole("button", { name: /Account:/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  return screen.findByRole("dialog", { name: "Settings" });
}

function showSection(dialog: HTMLElement, name: string) {
  fireEvent.click(within(dialog).getByRole("tab", { name }));
}

function renderSettings(overrides: Partial<ComponentProps<typeof SettingsDialog>> = {}) {
  render(
    <SettingsDialog
      open
      onClose={vi.fn()}
      vaultName="Notes"
      onChangeVault={vi.fn()}
      theme="system"
      onThemeChange={vi.fn()}
      cloudSync={false}
      vaultPinned={false}
      onPinVaultChange={vi.fn()}
      pendingSyncCount={0}
      onClearCache={vi.fn(async () => {})}
      {...overrides}
    />,
  );
  return screen.getByRole("dialog", { name: "Settings" });
}

/** The dialog moves focus into itself after opening; wait for that before steering focus. */
async function renderSettledSettings(
  overrides: Partial<ComponentProps<typeof SettingsDialog>> = {},
) {
  const dialog = renderSettings(overrides);
  await vi.waitFor(() => expect(document.activeElement).not.toBe(document.body));
  return dialog;
}

const SECTIONS = ["Appearance", "Editor", "Vault", "Plugins", "Sync & Storage"];

/** Every control, by the section it must live in. */
const SECTION_CONTROLS: Record<string, ((dialog: HTMLElement) => HTMLElement | null)[]> = {
  Appearance: [
    (d) => within(d).queryByRole("radiogroup", { name: "Theme" }),
    (d) => within(d).queryByRole("radiogroup", { name: "Layout" }),
    (d) => within(d).queryByRole("switch", { name: "Custom CSS" }),
    (d) => within(d).queryByLabelText("Styles folder"),
    (d) => within(d).queryByTestId("settings-custom-css-status"),
  ],
  Editor: [
    (d) => within(d).queryByRole("radiogroup", { name: "Default mode" }),
    (d) => within(d).queryByRole("switch", { name: "URL link previews" }),
    (d) => within(d).queryByRole("switch", { name: "Read-only mode" }),
    (d) => within(d).queryByRole("switch", { name: "Focus mode" }),
    (d) => within(d).queryByRole("switch", { name: "Typewriter mode" }),
  ],
  Vault: [
    (d) => within(d).queryByTestId("settings-vault-name"),
    (d) => within(d).queryByRole("button", { name: "Change vault…" }),
    (d) => within(d).queryByLabelText("Attachments folder"),
    (d) => within(d).queryByRole("switch", { name: "Show attachments folder" }),
    (d) => within(d).queryByLabelText("Daily notes folder"),
    (d) => within(d).queryByLabelText("Templates folder"),
  ],
  Plugins: [
    (d) => within(d).queryByRole("switch", { name: "User plugins" }),
    (d) => within(d).queryByLabelText("Plugins folder"),
    (d) => within(d).queryByTestId("settings-user-plugins-status"),
  ],
  "Sync & Storage": [
    (d) => within(d).queryByTestId("settings-cloud-sync"),
    (d) => within(d).queryByRole("switch", { name: "Offline vault" }),
    (d) => within(d).queryByRole("button", { name: "Clear local cache" }),
  ],
};

describe("Settings sections", () => {
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

  afterEach(() => {
    if (originalMatchMedia) {
      Object.defineProperty(window, "matchMedia", originalMatchMedia);
    }
  });

  function mockNarrowViewport(narrow: boolean) {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: narrow && query === "(max-width: 47.99rem)",
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    });
  }

  it("lists the five sections in order with Appearance selected", () => {
    const dialog = renderSettings();
    const list = within(dialog).getByRole("tablist", { name: "Settings sections" });
    const tabs = within(list).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(SECTIONS);
    expect(within(list).getByRole("tab", { name: "Appearance" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const panel = within(dialog).getByRole("tabpanel");
    expect(within(panel).getByRole("heading", { name: "Appearance" })).toBeInTheDocument();
  });

  it("moves between sections with the Up and Down arrows", async () => {
    const dialog = await renderSettledSettings();
    const appearance = within(dialog).getByRole("tab", { name: "Appearance" });
    appearance.focus();
    fireEvent.keyDown(appearance, { key: "ArrowDown" });
    const editor = within(dialog).getByRole("tab", { name: "Editor" });
    await vi.waitFor(() => expect(editor).toHaveAttribute("aria-selected", "true"));
    expect(document.activeElement).toBe(editor);
    expect(within(dialog).getByRole("tabpanel", { name: "Editor" })).toBeInTheDocument();

    fireEvent.keyDown(editor, { key: "ArrowUp" });
    await vi.waitFor(() => expect(appearance).toHaveAttribute("aria-selected", "true"));
    expect(document.activeElement).toBe(appearance);
  });

  it("shows each control only in its own section", () => {
    const dialog = renderSettings();
    for (const section of SECTIONS) {
      showSection(dialog, section);
      const panel = within(dialog).getByRole("tabpanel", { name: section });
      expect(within(panel).getByRole("heading", { name: section })).toBeInTheDocument();
      for (const [owner, controls] of Object.entries(SECTION_CONTROLS)) {
        for (const control of controls) {
          if (owner === section) {
            expect(control(panel)).toBeInTheDocument();
          } else {
            expect(control(dialog)).toBeNull();
          }
        }
      }
    }
  });

  it("drills into one section on narrow screens and goes back to the list", async () => {
    mockNarrowViewport(true);
    const dialog = await renderSettledSettings();
    const list = within(dialog).getByRole("tablist", { name: "Settings sections" });
    expect(within(list).getAllByRole("tab")).toHaveLength(5);
    expect(within(dialog).queryByRole("tabpanel")).toBeNull();

    const vaultTab = within(list).getByRole("tab", { name: "Vault" });
    fireEvent.click(vaultTab);
    const panel = within(dialog).getByRole("tabpanel", { name: "Vault" });
    expect(within(panel).getByTestId("settings-vault-name")).toHaveTextContent("Notes");
    expect(within(dialog).queryByRole("tablist")).toBeNull();
    const back = within(dialog).getByRole("button", { name: "Back to settings sections" });
    expect(document.activeElement).toBe(back);

    fireEvent.click(back);
    expect(within(dialog).getByRole("tablist", { name: "Settings sections" })).toBeVisible();
    expect(within(dialog).queryByRole("tabpanel")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Back to settings sections" })).toBeNull();
    expect(document.activeElement).toBe(within(dialog).getByRole("tab", { name: "Vault" }));
  });

  it("keeps exactly one section tab in the Tab order of the narrow list view", () => {
    mockNarrowViewport(true);
    const dialog = renderSettings();
    const tabs = within(dialog).getAllByRole("tab");
    expect(tabs.map((tab) => tab.getAttribute("tabindex"))).toEqual(["0", "-1", "-1", "-1", "-1"]);
  });

  it("returns focus to the section tab after Back when the screen narrowed while a section was open", async () => {
    let narrow = false;
    const listeners = new Set<() => void>();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        get matches() {
          return narrow && query === "(max-width: 47.99rem)";
        },
        media: query,
        addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
      }),
    });
    const dialog = await renderSettledSettings();
    showSection(dialog, "Sync & Storage");

    narrow = true;
    act(() => {
      for (const listener of listeners) {
        listener();
      }
    });
    const back = within(dialog).getByRole("button", { name: "Back to settings sections" });
    expect(document.activeElement).toBe(back);

    fireEvent.click(back);
    expect(document.activeElement).toBe(
      within(dialog).getByRole("tab", { name: "Sync & Storage" }),
    );
  });

  it("focuses the open section's tab when the screen widens while Back had focus", async () => {
    let narrow = true;
    const listeners = new Set<() => void>();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        get matches() {
          return narrow && query === "(max-width: 47.99rem)";
        },
        media: query,
        addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
      }),
    });
    const dialog = await renderSettledSettings();
    fireEvent.click(within(dialog).getByRole("tab", { name: "Vault" }));
    const back = within(dialog).getByRole("button", { name: "Back to settings sections" });
    expect(document.activeElement).toBe(back);

    narrow = false;
    act(() => {
      for (const listener of listeners) {
        listener();
      }
    });
    expect(within(dialog).queryByRole("button", { name: "Back to settings sections" })).toBeNull();
    expect(document.activeElement).toBe(within(dialog).getByRole("tab", { name: "Vault" }));
  });

  it("falls back to the desktop layout without matchMedia", () => {
    Reflect.deleteProperty(window, "matchMedia");
    const dialog = renderSettings();
    expect(within(dialog).getByRole("tabpanel", { name: "Appearance" })).toBeInTheDocument();
    expect(within(dialog).getByRole("radiogroup", { name: "Theme" })).toBeInTheDocument();
  });
});

describe("Settings dialog", () => {
  it("opens from the account popover and from Cmd+K, and closes on Escape", async () => {
    vault();
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    let dialog = await openSettingsFromAccount();
    showSection(dialog, "Vault");
    expect(within(dialog).getByTestId("settings-vault-name")).toHaveTextContent("Notes");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());

    pressCmdK();
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: ">settings" } });
    fireEvent.click(within(palette).getByRole("option", { name: /Open Settings/ }));
    dialog = await screen.findByRole("dialog", { name: "Settings" });
    const sections = within(dialog).getByRole("tablist", { name: "Settings sections" });
    expect(within(sections).getByRole("tab", { name: "Appearance" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("edits folder settings, rejects invalid names and resets a customized folder", async () => {
    vault();
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Vault");

    const attachments = within(dialog).getByLabelText("Attachments folder");
    expect(attachments).toHaveValue("_attachments");
    fireEvent.change(attachments, { target: { value: "a//b" } });
    expect(attachments).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByRole("alert")).toBeInTheDocument();
    fireEvent.blur(attachments);
    expect(getSettings().attachmentsFolder).toBe("_attachments");

    fireEvent.change(attachments, { target: { value: ".." } });
    expect(attachments).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(attachments, { target: { value: " Media " } });
    expect(attachments).toHaveAttribute("aria-invalid", "false");
    fireEvent.keyDown(attachments, { key: "Enter" });
    expect(getSettings().attachmentsFolder).toBe("Media");
    expect(attachments).toHaveValue("Media");

    const daily = within(dialog).getByLabelText("Daily notes folder");
    expect(daily).toHaveValue("");
    fireEvent.change(daily, { target: { value: "Daily" } });
    fireEvent.blur(daily);
    expect(getSettings().dailyNotesFolder).toBe("Daily");
    fireEvent.change(daily, { target: { value: "" } });
    fireEvent.blur(daily);
    expect(getSettings().dailyNotesFolder).toBe("");

    const templates = within(dialog).getByLabelText("Templates folder");
    fireEvent.change(templates, { target: { value: "" } });
    expect(templates).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(templates, { target: { value: "Snippets" } });
    fireEvent.blur(templates);
    expect(getSettings().templatesFolder).toBe("Snippets");

    fireEvent.click(within(dialog).getByRole("button", { name: "Reset templates folder" }));
    expect(getSettings().templatesFolder).toBe("Templates");
    expect(templates).toHaveValue("Templates");
    expect(JSON.parse(localStorage.getItem("markyard:settings") ?? "{}")).toMatchObject({
      attachmentsFolder: "Media",
    });
  });

  it("validates and normalizes vault-relative paths for Attachments, Templates and Daily notes folders", async () => {
    vault();
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Vault");

    const attachments = within(dialog).getByLabelText("Attachments folder");
    fireEvent.change(attachments, { target: { value: "Assets//Images" } });
    expect(attachments).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/empty/i);
    fireEvent.blur(attachments);
    expect(getSettings().attachmentsFolder).toBe("_attachments");

    fireEvent.change(attachments, { target: { value: "Assets/../Images" } });
    expect(attachments).toHaveAttribute("aria-invalid", "true");
    fireEvent.keyDown(attachments, { key: "Enter" });
    expect(getSettings().attachmentsFolder).toBe("_attachments");

    fireEvent.change(attachments, { target: { value: " / Assets / Images / " } });
    expect(attachments).toHaveAttribute("aria-invalid", "false");
    fireEvent.blur(attachments);
    expect(getSettings().attachmentsFolder).toBe("Assets/Images");
    expect(attachments).toHaveValue("Assets/Images");

    fireEvent.click(within(dialog).getByRole("button", { name: "Reset attachments folder" }));
    expect(getSettings().attachmentsFolder).toBe("_attachments");
    expect(attachments).toHaveValue("_attachments");

    const templates = within(dialog).getByLabelText("Templates folder");
    fireEvent.change(templates, { target: { value: "Meta//Templates" } });
    expect(templates).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/empty/i);
    fireEvent.blur(templates);
    expect(getSettings().templatesFolder).toBe("Templates");

    fireEvent.change(templates, { target: { value: "Meta/../Templates" } });
    expect(templates).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByRole("alert")).toBeInTheDocument();
    fireEvent.keyDown(templates, { key: "Enter" });
    expect(getSettings().templatesFolder).toBe("Templates");

    fireEvent.change(templates, { target: { value: `Meta/${"a".repeat(256)}` } });
    expect(templates).toHaveAttribute("aria-invalid", "true");

    fireEvent.change(templates, { target: { value: "/Meta/Templates/" } });
    expect(templates).toHaveAttribute("aria-invalid", "false");
    fireEvent.blur(templates);
    expect(getSettings().templatesFolder).toBe("Meta/Templates");
    expect(templates).toHaveValue("Meta/Templates");

    const daily = within(dialog).getByLabelText("Daily notes folder");
    fireEvent.change(daily, { target: { value: "Journal/./Daily" } });
    expect(daily).toHaveAttribute("aria-invalid", "true");
    fireEvent.blur(daily);
    expect(getSettings().dailyNotesFolder).toBe("");

    fireEvent.change(daily, { target: { value: " / Journal / Daily / " } });
    expect(daily).toHaveAttribute("aria-invalid", "false");
    fireEvent.keyDown(daily, { key: "Enter" });
    expect(getSettings().dailyNotesFolder).toBe("Journal/Daily");
    expect(daily).toHaveValue("Journal/Daily");

    fireEvent.click(within(dialog).getByRole("button", { name: "Reset daily notes folder" }));
    expect(getSettings().dailyNotesFolder).toBe("");
    expect(daily).toHaveValue("");
  });

  it("toggles theme, default mode, link previews and view modes", async () => {
    vault();
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    const dialog = await openSettingsFromAccount();

    const theme = within(dialog).getByRole("radiogroup", { name: "Theme" });
    fireEvent.click(within(theme).getByRole("radio", { name: "Dark" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    const layout = within(dialog).getByRole("radiogroup", { name: "Layout" });
    expect(within(layout).getByRole("radio", { name: "Default" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(within(layout).getByRole("radio", { name: "Borderless" }));
    expect(getSettings().layout).toBe("borderless");
    expect(document.documentElement.dataset.layout).toBe("borderless");
    fireEvent.click(within(layout).getByRole("radio", { name: "Default" }));
    expect(getSettings().layout).toBe("default");
    expect(document.documentElement.dataset.layout).toBeUndefined();

    showSection(dialog, "Editor");
    const mode = within(dialog).getByRole("radiogroup", { name: "Default mode" });
    expect(within(mode).getByRole("radio", { name: "Preview" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(within(mode).getByRole("radio", { name: "Edit" }));
    expect(getSettings().defaultMode).toBe("edit");

    showSection(dialog, "Vault");
    const showAttachments = within(dialog).getByRole("switch", {
      name: "Show attachments folder",
    });
    expect(showAttachments).toHaveAttribute("aria-checked", "true");
    expect(showAttachments).toHaveAttribute("data-slot", "switch");
    expect(showAttachments).toHaveAttribute("data-checked");
    expect(showAttachments).toHaveAccessibleDescription(
      "Show the attachments folder in the file tree, move picker and command palette.",
    );
    fireEvent.click(showAttachments);
    expect(showAttachments).toHaveAttribute("aria-checked", "false");
    expect(showAttachments).not.toHaveAttribute("data-checked");
    expect(getSettings().showAttachmentsFolder).toBe(false);

    showSection(dialog, "Editor");
    const previews = within(dialog).getByRole("switch", { name: "URL link previews" });
    expect(previews).toHaveAttribute("aria-checked", "true");
    fireEvent.click(previews);
    expect(previews).toHaveAttribute("aria-checked", "false");
    expect(getSettings().linkPreviewsEnabled).toBe(false);

    fireEvent.click(within(dialog).getByRole("switch", { name: "Focus mode" }));
    fireEvent.click(within(dialog).getByRole("switch", { name: "Typewriter mode" }));
    expect(getViewPrefs()).toMatchObject({ focusMode: true, typewriterMode: true });
    fireEvent.click(within(dialog).getByRole("switch", { name: "Read-only mode" }));
    expect(getViewPrefs().readOnly).toBe(true);
  });

  it("opens notes in the default mode chosen in Settings", async () => {
    updateSettings({ defaultMode: "edit" });
    vault();
    render(<App />);
    fireEvent.click(await screen.findByRole("treeitem", { name: /a\.md/ }));
    expect(await screen.findByRole("region", { name: "Editor" })).toBeInTheDocument();
  });

  it("shows the cloud sync status", async () => {
    vault({ cloudSync: false });
    const { unmount } = render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    let dialog = await openSettingsFromAccount();
    showSection(dialog, "Sync & Storage");
    expect(within(dialog).getByTestId("settings-cloud-sync")).toHaveTextContent(/^Local only$/);
    unmount();

    server.resetHandlers();
    vault({ cloudSync: true });
    server.use(
      http.get("/api/state", () =>
        HttpResponse.json({ enabled: true, state: null, updatedAt: null }),
      ),
      http.put("/api/state", async ({ request }) =>
        HttpResponse.json({ enabled: true, ...((await request.json()) as object) }),
      ),
    );
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    dialog = await openSettingsFromAccount();
    showSection(dialog, "Sync & Storage");
    // Whatever the backend (D1 on Cloudflare, SQLite on the Node host), the copy names none.
    expect(within(dialog).getByTestId("settings-cloud-sync")).toHaveTextContent(/^Active$/);
  });

  it("clears the local cache after confirming and reloads the tree from Drive", async () => {
    let listings = 0;
    vault();
    server.use(
      http.get("/api/folders/root-id/children", () => {
        listings += 1;
        return HttpResponse.json({ nodes: [node("a-id", "a.md", "markdown")] });
      }),
    );
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    expect(listings).toBe(1);
    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Sync & Storage");

    fireEvent.click(within(dialog).getByRole("button", { name: "Clear local cache" }));
    const confirm = within(dialog).getByRole("group", { name: "Confirm clearing the local cache" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Clear cache" }));
    expect(await within(dialog).findByText("Local cache cleared.")).toBeInTheDocument();
    // Reloaded from Drive (not the cleared cache), and listed exactly once.
    expect(await screen.findByRole("treeitem", { name: /a\.md/ })).toBeInTheDocument();
    await vi.waitFor(() => expect(listings).toBeGreaterThanOrEqual(2));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(listings).toBe(2);
  });

  it("moves focus into the Clear local cache confirm and restores it to the trigger", async () => {
    let resolveClear!: () => void;
    const onClearCache = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveClear = resolve;
        }),
    );
    const dialog = await renderSettledSettings({ onClearCache });
    showSection(dialog, "Sync & Storage");

    // Opening confirm moves focus to Cancel instead of dropping to body.
    const trigger = within(dialog).getByRole("button", { name: "Clear local cache" });
    trigger.focus();
    fireEvent.click(trigger);
    const confirm = within(dialog).getByRole("group", {
      name: "Confirm clearing the local cache",
    });
    const cancel = within(confirm).getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancel);

    // Cancelling returns focus to the trigger button.
    fireEvent.click(cancel);
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Clear local cache" }),
    );

    // Confirming returns focus to the trigger button once onClearCache resolves.
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear local cache" }));
    fireEvent.click(
      within(
        within(dialog).getByRole("group", { name: "Confirm clearing the local cache" }),
      ).getByRole("button", { name: "Clear cache" }),
    );
    act(() => {
      resolveClear();
    });
    expect(await within(dialog).findByText("Local cache cleared.")).toBeInTheDocument();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(
        within(dialog).getByRole("button", { name: "Clear local cache" }),
      );
    });
  });

  it("does not steal focus when focus moves outside Local cache while clearing", async () => {
    let resolveClear!: () => void;
    const onClearCache = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveClear = resolve;
        }),
    );
    const dialog = await renderSettledSettings({ onClearCache });
    showSection(dialog, "Sync & Storage");

    fireEvent.click(within(dialog).getByRole("button", { name: "Clear local cache" }));
    fireEvent.click(
      within(
        within(dialog).getByRole("group", { name: "Confirm clearing the local cache" }),
      ).getByRole("button", { name: "Clear cache" }),
    );

    const offlineSwitch = within(dialog).getByRole("switch", { name: "Offline vault" });
    offlineSwitch.focus();
    expect(document.activeElement).toBe(offlineSwitch);

    act(() => {
      resolveClear();
    });
    expect(await within(dialog).findByText("Local cache cleared.")).toBeInTheDocument();
    expect(document.activeElement).toBe(offlineSwitch);
  });

  it("controls custom CSS via the Appearance switch and Styles folder and shows all status states", async () => {
    vault({}, [node("a-id", "a.md", "markdown"), node("styles-dir", "_styles", "folder")]);
    server.use(
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/files/look-id/content", () =>
        markdown("```css\n.markdown-preview h1 { color: rgb(255, 0, 0); }\n```", "e1"),
      ),
    );

    const { unmount } = render(<App />);
    await vi.waitFor(() => {
      expect(getCustomCssSheet()!.cssRules.length).toBeGreaterThan(0);
    });

    let dialog = await openSettingsFromAccount();
    expect(within(dialog).getByTestId("settings-custom-css-status")).toHaveTextContent(
      "Loaded: look.md",
    );
    // Announced to assistive tech when it changes (WCAG 4.1.3).
    expect(within(dialog).getByTestId("settings-custom-css-status")).toHaveAttribute(
      "role",
      "status",
    );

    // Edit Styles folder to a missing folder and turn Custom CSS off: sheet empties and both persist.
    const stylesInput = within(dialog).getByLabelText("Styles folder");
    expect(stylesInput).toHaveValue("_styles");
    fireEvent.change(stylesInput, { target: { value: "MyStyles" } });
    fireEvent.blur(stylesInput);
    expect(getSettings().stylesFolder).toBe("MyStyles");
    await vi.waitFor(() => {
      expect(within(dialog).getByTestId("settings-custom-css-status")).toHaveTextContent(
        "MyStyles does not exist",
      );
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Reset styles folder" }));
    await vi.waitFor(() => {
      expect(within(dialog).getByTestId("settings-custom-css-status")).toHaveTextContent(
        "Loaded: look.md",
      );
    });

    const toggle = within(dialog).getByRole("switch", { name: "Custom CSS" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(getSettings().customCss).toBe(false);
    expect(within(dialog).getByTestId("settings-custom-css-status")).toHaveTextContent(
      "Custom CSS is off",
    );
    await vi.waitFor(() => {
      expect(getCustomCssSheet()!.cssRules.length).toBe(0);
    });

    fireEvent.change(stylesInput, { target: { value: "theme" } });
    fireEvent.blur(stylesInput);
    resetSettings({ keepStorage: true });
    expect(getSettings()).toMatchObject({ customCss: false, stylesFolder: "theme" });
    unmount();

    // Existing _styles folder with no style notes reports "No style notes in _styles".
    resetSettings();
    server.resetHandlers();
    vault({}, [node("a-id", "a.md", "markdown"), node("styles-empty", "_styles", "folder")]);
    server.use(
      http.get("/api/folders/styles-empty/children", () => HttpResponse.json({ nodes: [] })),
    );
    const { unmount: unmountNoNotes } = render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    dialog = await openSettingsFromAccount();
    await vi.waitFor(() => {
      expect(within(dialog).getByTestId("settings-custom-css-status")).toHaveTextContent(
        "No style notes in _styles",
      );
    });
    unmountNoNotes();

    // Absent _styles folder in a listed root reports that the folder does not exist.
    resetSettings();
    server.resetHandlers();
    vault();
    const { unmount: unmountMissing } = render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    dialog = await openSettingsFromAccount();
    await vi.waitFor(() => {
      expect(within(dialog).getByTestId("settings-custom-css-status")).toHaveTextContent(
        "_styles does not exist",
      );
    });
    unmountMissing();

    // Disabled by ?nocss=1.
    history.replaceState(null, "", "/?nocss=1");
    resetCustomCssForTests();
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    dialog = await openSettingsFromAccount();
    expect(within(dialog).getByTestId("settings-custom-css-status")).toHaveTextContent(
      "Disabled for this load by ?nocss=1",
    );
  });

  it("validates and normalizes vault-relative Styles folder paths and reports missing vs empty vs loaded nested paths", async () => {
    vault({}, [node("a-id", "a.md", "markdown"), node("meta-dir", "Meta", "folder")]);
    server.use(
      http.get("/api/folders/meta-dir/children", () =>
        HttpResponse.json({
          nodes: [
            node("styles-dir", "Styles", "folder"),
            node("empty-styles-dir", "EmptyStyles", "folder"),
          ],
        }),
      ),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/folders/empty-styles-dir/children", () => HttpResponse.json({ nodes: [] })),
      http.get("/api/files/look-id/content", () =>
        markdown("```css\n.nested-style { color: rgb(12, 34, 56); }\n```", "e1"),
      ),
    );

    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    const dialog = await openSettingsFromAccount();
    const stylesInput = within(dialog).getByLabelText("Styles folder");

    // Rejects invalid paths without updating settings.
    fireEvent.change(stylesInput, { target: { value: "Meta//Styles" } });
    expect(stylesInput).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/empty/i);
    fireEvent.blur(stylesInput);
    expect(getSettings().stylesFolder).toBe("_styles");

    fireEvent.change(stylesInput, { target: { value: "Meta/../Styles" } });
    expect(stylesInput).toHaveAttribute("aria-invalid", "true");
    fireEvent.keyDown(stylesInput, { key: "Enter" });
    expect(getSettings().stylesFolder).toBe("_styles");

    fireEvent.change(stylesInput, { target: { value: `Meta/${"a".repeat(256)}` } });
    expect(stylesInput).toHaveAttribute("aria-invalid", "true");

    // Missing nested path reports that it does not exist.
    fireEvent.change(stylesInput, { target: { value: " / Meta / Missing / " } });
    expect(stylesInput).toHaveAttribute("aria-invalid", "false");
    fireEvent.blur(stylesInput);
    expect(getSettings().stylesFolder).toBe("Meta/Missing");
    expect(stylesInput).toHaveValue("Meta/Missing");
    await vi.waitFor(() => {
      expect(within(dialog).getByTestId("settings-custom-css-status")).toHaveTextContent(
        "Meta/Missing does not exist",
      );
    });

    // Existing nested path with no style notes reports "No style notes in Meta/EmptyStyles".
    fireEvent.change(stylesInput, { target: { value: "/Meta/EmptyStyles/" } });
    fireEvent.keyDown(stylesInput, { key: "Enter" });
    expect(getSettings().stylesFolder).toBe("Meta/EmptyStyles");
    await vi.waitFor(() => {
      expect(within(dialog).getByTestId("settings-custom-css-status")).toHaveTextContent(
        "No style notes in Meta/EmptyStyles",
      );
    });

    // Existing nested path with a style note loads and applies its CSS.
    fireEvent.change(stylesInput, { target: { value: " / Meta / Styles / " } });
    fireEvent.blur(stylesInput);
    expect(getSettings().stylesFolder).toBe("Meta/Styles");
    await vi.waitFor(() => {
      expect(within(dialog).getByTestId("settings-custom-css-status")).toHaveTextContent(
        "Loaded: look.md",
      );
    });
    expect(getCustomCssSheet()!.cssRules[0]?.cssText).toContain("rgb(12, 34, 56)");
  });
});

describe("link previews setting", () => {
  it("renders external links as plain links with no hover card or bookmark when disabled", async () => {
    server.use(
      http.get("/api/link-preview", () =>
        HttpResponse.json({ url: "https://example.com/post", hostname: "example.com", title: "T" }),
      ),
    );
    updateSettings({ linkPreviewsEnabled: false });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Preview text={"Read [the post](https://example.com/post).\n\nhttps://example.com/bare"} />
      </QueryClientProvider>,
    );

    const link = screen.getByRole("link", { name: "the post" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    fireEvent.mouseEnter(link);
    fireEvent.focus(link);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(screen.getByRole("link", { name: "https://example.com/bare" })).toBeInTheDocument();
    expect(screen.queryByTestId("link-bookmark")).toBeNull();
    expect(linkPreviewRequests).toBe(0);
  });
});

describe("daily notes folder", () => {
  it("creates the Daily folder when missing and today's note inside it", async () => {
    updateSettings({ dailyNotesFolder: "Daily" });
    const today = todayNoteName();
    const folderPosts: { parentId: string; name: string }[] = [];
    const filePosts: { folderId: string; name: string }[] = [];
    vault();
    server.use(
      http.post("/api/folders/:id/folders", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        folderPosts.push({ parentId: String(params.id), name: body.name });
        return HttpResponse.json(node("daily-folder", body.name, "folder"), { status: 201 });
      }),
      http.post("/api/folders/:id/files", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        filePosts.push({ folderId: String(params.id), name: body.name });
        return HttpResponse.json(node("today-id", body.name, "markdown"), {
          status: 201,
          headers: { ETag: '"etag-today"' },
        });
      }),
    );
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    pressCmdK();
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: ">today" } });
    fireEvent.click(within(palette).getByRole("option", { name: /Today's note/ }));

    const editor = await screen.findByRole("region", { name: "Editor" });
    expect(within(editor).getByRole("heading", { level: 2, name: today })).toBeInTheDocument();
    expect(folderPosts).toEqual([{ parentId: "root-id", name: "Daily" }]);
    expect(filePosts).toEqual([{ folderId: "daily-folder", name: today }]);
    expect(await screen.findByRole("treeitem", { name: /Daily/ })).toBeInTheDocument();
  });

  it("opens today's note already inside an existing Daily folder (case-insensitive)", async () => {
    updateSettings({ dailyNotesFolder: "daily" });
    const today = todayNoteName();
    vault({}, [node("a-id", "a.md", "markdown"), node("daily-folder", "Daily", "folder")]);
    server.use(
      http.get("/api/folders/daily-folder/children", () =>
        HttpResponse.json({ nodes: [node("today-id", today, "markdown")] }),
      ),
      http.get("/api/files/today-id/content", () => markdown("# Already here", "et")),
    );
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    pressCmdK();
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: ">today" } });
    fireEvent.click(within(palette).getByRole("option", { name: /Today's note/ }));

    const preview = await screen.findByRole("region", { name: "Preview" });
    expect(
      await within(preview).findByRole("heading", { name: "Already here" }),
    ).toBeInTheDocument();
    expect(new URLSearchParams(location.search).get("file")).toBe("today-id");
  });

  it("creates missing nested Journal/Daily folders online and puts today's note inside", async () => {
    updateSettings({ dailyNotesFolder: "Journal/Daily" });
    const today = todayNoteName();
    const folderPosts: { parentId: string; name: string }[] = [];
    const filePosts: { folderId: string; name: string }[] = [];
    vault();
    server.use(
      http.post("/api/folders/:id/folders", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        folderPosts.push({ parentId: String(params.id), name: body.name });
        const id = body.name === "Journal" ? "journal-folder" : "daily-folder";
        return HttpResponse.json(node(id, body.name, "folder"), { status: 201 });
      }),
      http.post("/api/folders/:id/files", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        filePosts.push({ folderId: String(params.id), name: body.name });
        return HttpResponse.json(node("today-id", body.name, "markdown"), {
          status: 201,
          headers: { ETag: '"etag-today"' },
        });
      }),
    );
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    pressCmdK();
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: ">today" } });
    fireEvent.click(within(palette).getByRole("option", { name: /Today's note/ }));

    const editor = await screen.findByRole("region", { name: "Editor" });
    expect(within(editor).getByRole("heading", { level: 2, name: today })).toBeInTheDocument();
    expect(folderPosts).toEqual([
      { parentId: "root-id", name: "Journal" },
      { parentId: "journal-folder", name: "Daily" },
    ]);
    expect(filePosts).toEqual([{ folderId: "daily-folder", name: today }]);
  });

  it("opens today's note inside an existing nested Daily folder, preferring exact case", async () => {
    updateSettings({ dailyNotesFolder: "Journal/Daily" });
    const today = todayNoteName();
    vault({}, [
      node("a-id", "a.md", "markdown"),
      node("journal-lower", "journal", "folder"),
      node("journal-exact", "Journal", "folder"),
    ]);
    server.use(
      http.get("/api/folders/journal-exact/children", () =>
        HttpResponse.json({
          nodes: [node("daily-lower", "daily", "folder"), node("daily-exact", "Daily", "folder")],
        }),
      ),
      http.get("/api/folders/daily-exact/children", () =>
        HttpResponse.json({ nodes: [node("today-nested", today, "markdown")] }),
      ),
      http.get("/api/files/today-nested/content", () => markdown("# Nested daily", "et-nested")),
    );
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    pressCmdK();
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: ">today" } });
    fireEvent.click(within(palette).getByRole("option", { name: /Today's note/ }));

    const preview = await screen.findByRole("region", { name: "Preview" });
    expect(
      await within(preview).findByRole("heading", { name: "Nested daily" }),
    ).toBeInTheDocument();
    expect(new URLSearchParams(location.search).get("file")).toBe("today-nested");
  });
});

describe("folder picker", () => {
  function vaultWithNestedFolders() {
    vault({}, [
      node("a-id", "a.md", "markdown"),
      node("meta-id", "Meta", "folder"),
      node("journal-id", "Journal", "folder"),
      node("styles-id", "_styles", "folder"),
      node("att-id", "_attachments", "folder"),
    ]);
    server.use(
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "1" })),
      http.get("/api/folders/styles-id/children", () => HttpResponse.json({ nodes: [] })),
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "meta-id", name: "Meta", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "tpl-id", name: "Templates", parentId: "meta-id", modifiedTime: MODIFIED },
            { id: "journal-id", name: "Journal", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "daily-id", name: "Daily", parentId: "journal-id", modifiedTime: MODIFIED },
            { id: "styles-id", name: "_styles", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "att-id", name: "_attachments", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [],
          truncated: false,
        }),
      ),
    );
  }

  it("lists vault folders by full path from the vault index, filters as you type, and saves a chosen option", async () => {
    vaultWithNestedFolders();
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Vault");

    const templates = within(dialog).getByRole("combobox", { name: "Templates folder" });
    expect(templates).toHaveValue("Templates");
    expect(templates).toHaveAttribute("aria-expanded", "false");

    // Open the picker via its trigger button and wait for indexed nested paths.
    fireEvent.click(within(dialog).getByRole("button", { name: "Show templates folder options" }));
    const listbox = await screen.findByRole("listbox", { name: "Templates folder" });
    expect(templates).toHaveAttribute("aria-expanded", "true");
    expect(templates).toHaveAttribute("aria-controls", listbox.id);

    await vi.waitFor(() => {
      const optionNames = within(listbox)
        .getAllByRole("option")
        .map((option) => option.textContent);
      expect(optionNames).toEqual([
        "_attachments",
        "_styles",
        "Journal",
        "Journal/Daily",
        "Meta",
        "Meta/Templates",
      ]);
    });

    // Typing filters the options by full path.
    fireEvent.change(templates, { target: { value: "meta/t" } });
    await vi.waitFor(() => {
      const visible = within(listbox)
        .getAllByRole("option")
        .filter((option) => !option.hasAttribute("hidden"))
        .map((option) => option.textContent);
      expect(visible).toEqual(["Meta/Templates"]);
    });

    // Clicking the option saves it and closes the listbox.
    fireEvent.click(within(listbox).getByRole("option", { name: "Meta/Templates" }));
    expect(getSettings().templatesFolder).toBe("Meta/Templates");
    expect(templates).toHaveValue("Meta/Templates");
    await vi.waitFor(() => expect(templates).toHaveAttribute("aria-expanded", "false"));

    // Reopening marks the saved folder as selected.
    fireEvent.click(within(dialog).getByRole("button", { name: "Show templates folder options" }));
    const reopened = await screen.findByRole("listbox", { name: "Templates folder" });
    expect(within(reopened).getByRole("option", { name: "Meta/Templates" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("lists nested vault folders for the Styles folder and saves a nested selection", async () => {
    vaultWithNestedFolders();
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    const dialog = await openSettingsFromAccount();
    // Appearance tab is active and holds Styles folder, which accepts vault-relative paths.
    const styles = within(dialog).getByRole("combobox", { name: "Styles folder" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Show styles folder options" }));
    const listbox = await screen.findByRole("listbox", { name: "Styles folder" });

    await vi.waitFor(() => {
      const optionNames = within(listbox)
        .getAllByRole("option")
        .map((option) => option.textContent);
      expect(optionNames).toEqual([
        "_attachments",
        "_styles",
        "Journal",
        "Journal/Daily",
        "Meta",
        "Meta/Templates",
      ]);
    });
    expect(within(listbox).getByRole("option", { name: "_styles" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    fireEvent.click(within(listbox).getByRole("option", { name: "Meta/Templates" }));
    expect(getSettings().stylesFolder).toBe("Meta/Templates");
    expect(styles).toHaveValue("Meta/Templates");
  });

  it("supports keyboard-only navigation, selection, Escape cancellation, and typing a new valid path", async () => {
    vaultWithNestedFolders();
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Vault");

    const daily = within(dialog).getByRole("combobox", { name: "Daily notes folder" });
    daily.focus();

    // ArrowDown opens the popup and highlights the first option via aria-activedescendant.
    fireEvent.keyDown(daily, { key: "ArrowDown" });
    const listbox = await screen.findByRole("listbox", { name: "Daily notes folder" });
    await vi.waitFor(() => {
      expect(within(listbox).getByRole("option", { name: "Journal/Daily" })).toBeInTheDocument();
    });

    // Move highlight to Journal/Daily with ArrowDown and choose it with Enter.
    const targetOption = within(listbox).getByRole("option", { name: "Journal/Daily" });
    for (let step = 0; step < 6; step += 1) {
      if (daily.getAttribute("aria-activedescendant") === targetOption.id) {
        break;
      }
      fireEvent.keyDown(daily, { key: "ArrowDown" });
    }
    expect(daily).toHaveAttribute("aria-activedescendant", targetOption.id);
    fireEvent.keyDown(daily, { key: "Enter" });
    expect(getSettings().dailyNotesFolder).toBe("Journal/Daily");
    expect(daily).toHaveValue("Journal/Daily");
    await vi.waitFor(() => expect(daily).toHaveAttribute("aria-expanded", "false"));

    // Typing an uncommitted draft and pressing Escape closes the picker without saving or closing Settings.
    fireEvent.change(daily, { target: { value: "Unsaved/Path" } });
    await vi.waitFor(() => expect(daily).toHaveAttribute("aria-expanded", "true"));
    fireEvent.keyDown(daily, { key: "Escape" });
    await vi.waitFor(() => expect(daily).toHaveAttribute("aria-expanded", "false"));
    expect(getSettings().dailyNotesFolder).toBe("Journal/Daily");
    expect(daily).toHaveValue("Journal/Daily");
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument();

    // Typing a not-yet-existing path (even a prefix of an existing folder) and pressing Enter saves it.
    fireEvent.change(daily, { target: { value: "/Journal/NewDaily/" } });
    fireEvent.keyDown(daily, { key: "Enter" });
    expect(getSettings().dailyNotesFolder).toBe("Journal/NewDaily");
    expect(daily).toHaveValue("Journal/NewDaily");

    // Clearing Daily notes folder and pressing Enter saves vault root (empty string).
    fireEvent.change(daily, { target: { value: "" } });
    fireEvent.keyDown(daily, { key: "Enter" });
    expect(getSettings().dailyNotesFolder).toBe("");
    expect(daily).toHaveValue("");

    // Pressing Enter on a typed prefix of an existing folder saves the typed folder, not the child.
    fireEvent.change(daily, { target: { value: "Jour" } });
    fireEvent.keyDown(daily, { key: "Enter" });
    expect(getSettings().dailyNotesFolder).toBe("Jour");
    expect(daily).toHaveValue("Jour");

    // Reset restores the default (vault root).
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset daily notes folder" }));
    expect(getSettings().dailyNotesFolder).toBe("");
    expect(daily).toHaveValue("");
  });

  it("exposes Convert legacy links and Repair links in Settings > Vault with confirm and aria-live summary", async () => {
    const noteContents = new Map<string, { text: string; etag: string }>([
      [
        "a-id",
        {
          text: "# Notes\n\n![legacy](/api/files/img-1/blob)\n![fallback](pixel.png)\n",
          etag: '"e1"',
        },
      ],
    ]);
    const puts: string[] = [];

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "tok-1" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({
          nodes: [node("att-id", "_attachments", "folder"), node("notes-id", "Docs", "folder")],
        }),
      ),
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "att-id", name: "_attachments", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "notes-id", name: "Docs", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [{ id: "a-id", name: "Guide.md", parentId: "notes-id", modifiedTime: MODIFIED }],
          images: [{ id: "img-1", name: "pixel.png", parentId: "att-id", modifiedTime: MODIFIED }],
          truncated: false,
        }),
      ),
      http.get("/api/files/a-id/content", () => {
        const entry = noteContents.get("a-id")!;
        return new HttpResponse(entry.text, {
          headers: { "Content-Type": "application/octet-stream", ETag: entry.etag },
        });
      }),
      http.put("/api/files/a-id/content", async ({ request }) => {
        const text = await request.text();
        puts.push(text);
        const nextEtag = `"e${puts.length + 1}"`;
        noteContents.set("a-id", { text, etag: nextEtag });
        return new HttpResponse(null, { status: 204, headers: { ETag: nextEtag } });
      }),
    );

    render(<App />);
    await screen.findByRole("treeitem", { name: /Docs/ });

    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Vault");

    // Inline confirm for Convert legacy links.
    fireEvent.click(within(dialog).getByRole("button", { name: "Convert legacy links" }));
    const confirmConvert = within(dialog).getByRole("group", {
      name: "Confirm converting legacy attachment links",
    });
    fireEvent.click(within(confirmConvert).getByRole("button", { name: "Convert links" }));

    const status = await within(dialog).findByTestId("link-maintenance-status");
    expect(status).toHaveAttribute("aria-live", "polite");
    await vi.waitFor(() => {
      expect(status).toHaveTextContent(/Converted 1 link in 1 note/i);
    });
    expect(puts).toHaveLength(1);
    expect(puts[0]).toContain("![legacy](../_attachments/pixel.png)");

    // Second run changes nothing.
    fireEvent.click(within(dialog).getByRole("button", { name: "Convert legacy links" }));
    const confirmAgain = within(dialog).getByRole("group", {
      name: "Confirm converting legacy attachment links",
    });
    fireEvent.click(within(confirmAgain).getByRole("button", { name: "Convert links" }));
    await vi.waitFor(() => {
      expect(status).toHaveTextContent(/No legacy links needed conversion/i);
    });
    expect(puts).toHaveLength(1);

    // Inline confirm for Repair links.
    fireEvent.click(within(dialog).getByRole("button", { name: "Repair links" }));
    const confirmRepair = within(dialog).getByRole("group", {
      name: "Confirm repairing attachment links",
    });
    fireEvent.click(within(confirmRepair).getByRole("button", { name: "Repair now" }));
    await vi.waitFor(() => {
      expect(status).toHaveTextContent(/Repaired 1 link in 1 note/i);
    });
    expect(puts).toHaveLength(2);
    expect(puts[1]).toContain("![fallback](../_attachments/pixel.png)");

    // Going offline disables both actions.
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(within(dialog).getByRole("button", { name: "Convert legacy links" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Repair links" })).toBeDisabled();
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
  });

  it("uses AA-contrast amber confirm buttons in LinkMaintenance", async () => {
    vault();
    server.use(
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "tok-1" })),
    );
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Vault");

    fireEvent.click(within(dialog).getByRole("button", { name: "Convert legacy links" }));
    const confirmConvert = within(dialog).getByRole("group", {
      name: "Confirm converting legacy attachment links",
    });
    const convertConfirm = within(confirmConvert).getByRole("button", { name: "Convert links" });
    expect(convertConfirm).toHaveClass("bg-amber-700", "hover:bg-amber-800");
    expect(convertConfirm).not.toHaveClass("bg-amber-600");

    fireEvent.click(within(dialog).getByRole("button", { name: "Repair links" }));
    const confirmRepair = within(dialog).getByRole("group", {
      name: "Confirm repairing attachment links",
    });
    const repairConfirm = within(confirmRepair).getByRole("button", { name: "Repair now" });
    expect(repairConfirm).toHaveClass("bg-amber-700", "hover:bg-amber-800");
    expect(repairConfirm).not.toHaveClass("bg-amber-600");
  });

  it("moves focus into LinkMaintenance confirm groups and restores it to the trigger", async () => {
    vault();
    server.use(
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "tok-1" })),
    );
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Vault");

    // Convert: opening confirm moves focus to Cancel instead of dropping to body.
    const convertTrigger = within(dialog).getByRole("button", { name: "Convert legacy links" });
    convertTrigger.focus();
    fireEvent.click(convertTrigger);
    const confirmConvert = within(dialog).getByRole("group", {
      name: "Confirm converting legacy attachment links",
    });
    const convertCancel = within(confirmConvert).getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(convertCancel);

    // Cancelling returns focus to the trigger button.
    fireEvent.click(convertCancel);
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Convert legacy links" }),
    );

    // Running convert returns focus to the trigger button once finished.
    fireEvent.click(within(dialog).getByRole("button", { name: "Convert legacy links" }));
    fireEvent.click(
      within(
        within(dialog).getByRole("group", {
          name: "Confirm converting legacy attachment links",
        }),
      ).getByRole("button", { name: "Convert links" }),
    );
    const status = await within(dialog).findByTestId("link-maintenance-status");
    await vi.waitFor(() => {
      expect(status).toHaveTextContent(/No legacy links needed conversion/i);
    });
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Convert legacy links" }),
    );

    // Repair: opening confirm moves focus to Cancel, cancel and completion restore Repair links.
    const repairTrigger = within(dialog).getByRole("button", { name: "Repair links" });
    repairTrigger.focus();
    fireEvent.click(repairTrigger);
    const confirmRepair = within(dialog).getByRole("group", {
      name: "Confirm repairing attachment links",
    });
    const repairCancel = within(confirmRepair).getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(repairCancel);

    fireEvent.click(repairCancel);
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Repair links" }),
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Repair links" }));
    fireEvent.click(
      within(
        within(dialog).getByRole("group", {
          name: "Confirm repairing attachment links",
        }),
      ).getByRole("button", { name: "Repair now" }),
    );
    await vi.waitFor(() => {
      expect(status).toHaveTextContent(/No fallback image links needed repair/i);
    });
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Repair links" }),
    );
  });
});

describe("Settings Plugins section", () => {
  const CHART_PLUGIN = [
    "---",
    "name: Chart",
    "kind: fence",
    "language: chart",
    "aliases: [graph]",
    "surfaces: [preview, live-preview]",
    "capabilities: [source, rewrite-own-fence]",
    "description: Renders charts",
    "---",
    "",
    "```js",
    "export default (root, ctx) => { root.textContent = ctx.source; };",
    "```",
  ].join("\n");

  const BROKEN_PLUGIN = "---\nname: Broken\nkind: command\nlanguage: broken\n---\nNo js fence";

  it("lists plugins with metadata and warnings, approves through confirmation dialog, revokes directly, and reflects the master switch", async () => {
    vault({}, [node("a-id", "a.md", "markdown"), node("plugins-dir", "_plugins", "folder")]);
    server.use(
      http.get("/api/folders/plugins-dir/children", () =>
        HttpResponse.json({
          nodes: [
            node("chart-id", "chart.md", "markdown"),
            node("broken-id", "broken.md", "markdown"),
          ],
        }),
      ),
      http.get("/api/files/chart-id/content", () => markdown(CHART_PLUGIN, "e1")),
      http.get("/api/files/broken-id/content", () => markdown(BROKEN_PLUGIN, "e1")),
    );

    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Plugins");

    const panel = within(dialog).getByRole("tabpanel", { name: "Plugins" });
    await vi.waitFor(() => {
      expect(within(panel).getByText("Chart")).toBeInTheDocument();
    });

    const list = within(panel).getByRole("list", { name: "User plugins" });
    expect(list).toHaveTextContent("chart.md");
    expect(list).toHaveTextContent("chart");
    expect(list).toHaveTextContent("rewrite-own-fence");
    expect(list).toHaveTextContent("Needs approval");
    expect(list).toHaveTextContent(/live-preview/);
    expect(list).toHaveTextContent("Broken");
    expect(list).toHaveTextContent("Invalid");

    const approveSwitch = within(list).getByRole("switch", { name: "Approve Chart" });
    expect(approveSwitch).toHaveAttribute("aria-checked", "false");

    // Clicking the switch opens the confirmation alert dialog listing capabilities; Cancel leaves it off.
    fireEvent.click(approveSwitch);
    const confirmDialog = await screen.findByRole("alertdialog", { name: /Approve “Chart”/ });
    expect(confirmDialog).toHaveTextContent("chart.md");
    expect(confirmDialog).toHaveTextContent("chart");
    expect(confirmDialog).toHaveTextContent("source");
    expect(confirmDialog).toHaveTextContent("rewrite-own-fence");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
    expect(getSettings().approvedPlugins).toEqual([]);
    expect(approveSwitch).toHaveAttribute("aria-checked", "false");

    // Approving enables the plugin and persists its hash.
    fireEvent.click(approveSwitch);
    const confirmDialog2 = await screen.findByRole("alertdialog", { name: /Approve “Chart”/ });
    fireEvent.click(within(confirmDialog2).getByRole("button", { name: "Approve" }));
    await vi.waitFor(() => {
      expect(getSettings().approvedPlugins).toHaveLength(1);
    });
    await vi.waitFor(() => {
      expect(approveSwitch).toHaveAttribute("aria-checked", "true");
      expect(list).toHaveTextContent("Enabled");
    });

    // Turning the master switch off turns enabled plugins off in the list.
    const masterSwitch = within(panel).getByRole("switch", { name: "User plugins" });
    fireEvent.click(masterSwitch);
    expect(getSettings().userPlugins).toBe(false);
    await vi.waitFor(() => {
      expect(within(panel).getByTestId("settings-user-plugins-status")).toHaveTextContent(
        "User plugins are off",
      );
      expect(list).toHaveTextContent("Off");
    });
    fireEvent.click(masterSwitch);
    await vi.waitFor(() => {
      expect(list).toHaveTextContent("Enabled");
    });

    // Revoking uses the same switch without opening a confirmation dialog.
    fireEvent.click(approveSwitch);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await vi.waitFor(() => {
      expect(getSettings().approvedPlugins).toEqual([]);
      expect(approveSwitch).toHaveAttribute("aria-checked", "false");
      expect(list).toHaveTextContent("Needs approval");
    });

    // Refuses a 65th approval with an alert message.
    const fullApprovals = Array.from({ length: 64 }, (_, i) => i.toString(16).padStart(64, "0"));
    act(() => updateSettings({ approvedPlugins: fullApprovals }));
    fireEvent.click(approveSwitch);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(within(panel).getByRole("alert")).toHaveTextContent(/64/);
    expect(getSettings().approvedPlugins).toHaveLength(64);
  });

  it("reports ?noplugins=1 recovery status in the Plugins section", async () => {
    vault({}, [node("a-id", "a.md", "markdown"), node("plugins-dir", "_plugins", "folder")]);
    server.use(
      http.get("/api/folders/plugins-dir/children", () =>
        HttpResponse.json({ nodes: [node("chart-id", "chart.md", "markdown")] }),
      ),
      http.get("/api/files/chart-id/content", () => markdown(CHART_PLUGIN, "e1")),
    );
    history.replaceState(null, "", "/?noplugins=1");
    resetUserPluginsForTests();

    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    const dialogNoPlugins = await openSettingsFromAccount();
    showSection(dialogNoPlugins, "Plugins");
    const panelNoPlugins = within(dialogNoPlugins).getByRole("tabpanel", { name: "Plugins" });
    expect(within(panelNoPlugins).getByTestId("settings-user-plugins-status")).toHaveTextContent(
      "Disabled for this load by ?noplugins=1",
    );
  });

  it("updates the Plugins section live when a plugin folder setting changes", async () => {
    vault({}, [node("a-id", "a.md", "markdown"), node("plugins-dir", "_plugins", "folder")]);
    server.use(
      http.get("/api/folders/plugins-dir/children", () =>
        HttpResponse.json({ nodes: [node("chart-id", "chart.md", "markdown")] }),
      ),
      http.get("/api/files/chart-id/content", () => markdown(CHART_PLUGIN, "e1")),
    );

    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Plugins");
    const panel = within(dialog).getByRole("tabpanel", { name: "Plugins" });
    await vi.waitFor(() => {
      expect(within(panel).getByText("Chart")).toBeInTheDocument();
    });

    const folderInput = within(panel).getByLabelText("Plugins folder");
    expect(folderInput).toHaveValue("_plugins");
    fireEvent.change(folderInput, { target: { value: "MissingPlugins" } });
    fireEvent.blur(folderInput);
    expect(getSettings().pluginsFolder).toBe("MissingPlugins");
    await vi.waitFor(() => {
      expect(within(panel).getByTestId("settings-user-plugins-status")).toHaveTextContent(
        "MissingPlugins does not exist",
      );
    });
  });

  it("shows shadowed and conflict statuses in the Plugins section", async () => {
    const SHADOWED_PLUGIN = [
      "---",
      "name: Mermaid Override",
      "kind: fence",
      "language: mermaid",
      "---",
      "",
      "```js",
      "export default () => {};",
      "```",
    ].join("\n");
    const CHART_TWO = [
      "---",
      "name: Chart Two",
      "kind: fence",
      "language: chart",
      "---",
      "",
      "```js",
      "export default () => { /* two */ };",
      "```",
    ].join("\n");

    vault({}, [node("a-id", "a.md", "markdown"), node("plugins-dir", "_plugins", "folder")]);
    server.use(
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "1" })),
      http.get("/api/folders/plugins-dir/children", () =>
        HttpResponse.json({
          nodes: [
            node("chart-id", "chart.md", "markdown"),
            node("chart2-id", "chart-two.md", "markdown"),
            node("mermaid-id", "mermaid.md", "markdown"),
          ],
        }),
      ),
      http.get("/api/files/chart-id/content", () => markdown(CHART_PLUGIN, "e1")),
      http.get("/api/files/chart2-id/content", () => markdown(CHART_TWO, "e1")),
      http.get("/api/files/mermaid-id/content", () => markdown(SHADOWED_PLUGIN, "e1")),
    );

    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    // Mermaid Override is Shadowed (disabled switch); approving both Chart plugins produces Conflict.
    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Plugins");
    const panel = within(dialog).getByRole("tabpanel", { name: "Plugins" });
    await vi.waitFor(() => {
      expect(within(panel).getByText("Chart")).toBeInTheDocument();
      expect(within(panel).getByText("Mermaid Override")).toBeInTheDocument();
    });
    const list = within(panel).getByRole("list", { name: "User plugins" });
    expect(list).toHaveTextContent("Shadowed");
    expect(within(list).getByRole("switch", { name: "Approve Mermaid Override" })).toBeDisabled();

    fireEvent.click(within(list).getByRole("switch", { name: "Approve Chart" }));
    let confirm = await screen.findByRole("alertdialog", { name: /Approve “Chart”/ });
    fireEvent.click(within(confirm).getByRole("button", { name: "Approve" }));
    await vi.waitFor(() => expect(getSettings().approvedPlugins).toHaveLength(1));

    fireEvent.click(within(list).getByRole("switch", { name: "Approve Chart Two" }));
    confirm = await screen.findByRole("alertdialog", { name: /Approve “Chart Two”/ });
    fireEvent.click(within(confirm).getByRole("button", { name: "Approve" }));
    await vi.waitFor(() => {
      expect(list).toHaveTextContent("Conflict");
      expect(list).toHaveTextContent(/Conflicts on chart/);
    });

    // Revoking Chart Two restores Chart to Enabled.
    fireEvent.click(within(list).getByRole("switch", { name: "Approve Chart Two" }));
    await vi.waitFor(() => expect(list).toHaveTextContent("Enabled"));
  });

  it("updates an approved plugin to Changed after saving a local edit", async () => {
    let chartContent = CHART_PLUGIN;

    vault({}, [node("a-id", "a.md", "markdown"), node("plugins-dir", "_plugins", "folder")]);
    server.use(
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "1" })),
      http.get("/api/folders/plugins-dir/children", () =>
        HttpResponse.json({
          nodes: [node("chart-id", "chart.md", "markdown")],
        }),
      ),
      http.get("/api/files/chart-id/content", () => markdown(chartContent, "e1")),
      http.put("/api/files/chart-id/content", async ({ request }) => {
        chartContent = await request.text();
        return HttpResponse.json(
          { id: "chart-id", etag: '"e2"', modifiedTime: MODIFIED },
          { headers: { ETag: '"e2"' } },
        );
      }),
    );

    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });

    // Approve Chart, then close Settings.
    let dialog = await openSettingsFromAccount();
    showSection(dialog, "Plugins");
    let panel = within(dialog).getByRole("tabpanel", { name: "Plugins" });
    await vi.waitFor(() => {
      expect(within(panel).getByText("Chart")).toBeInTheDocument();
    });
    const list = within(panel).getByRole("list", { name: "User plugins" });
    fireEvent.click(within(list).getByRole("switch", { name: "Approve Chart" }));
    const confirm = await screen.findByRole("alertdialog", { name: /Approve “Chart”/ });
    fireEvent.click(within(confirm).getByRole("button", { name: "Approve" }));
    await vi.waitFor(() => expect(list).toHaveTextContent("Enabled"));
    fireEvent.keyDown(dialog, { key: "Escape" });
    await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());

    // Open chart.md in the tree, switch to Edit mode, change the JS block, and save with Cmd+S.
    fireEvent.click(await screen.findByRole("treeitem", { name: /_plugins/ }));
    fireEvent.click(await screen.findByRole("treeitem", { name: /chart\.md/ }));
    const preview = await screen.findByRole("region", { name: "Preview" });
    fireEvent.click(await within(preview).findByTestId("editor-canvas"));
    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await vi.waitFor(() => {
      const textbox = editor
        .querySelector('[data-testid="editor-host"]')
        ?.shadowRoot?.querySelector<HTMLElement>('[role="textbox"][aria-label="Note text"]');
      const found = textbox ? EditorView.findFromDOM(textbox) : null;
      if (!found) {
        throw new Error("CodeMirror EditorView not mounted");
      }
      return found;
    });
    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: CHART_PLUGIN.replace("ctx.source", "ctx.source.toUpperCase()"),
        },
      });
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    await vi.waitFor(() => {
      expect(chartContent).toContain("toUpperCase()");
    });

    // Reopen Settings -> Plugins without reloading: Chart is now Changed and its switch is off.
    dialog = await openSettingsFromAccount();
    showSection(dialog, "Plugins");
    panel = within(dialog).getByRole("tabpanel", { name: "Plugins" });
    await vi.waitFor(() => {
      const updatedList = within(panel).getByRole("list", { name: "User plugins" });
      expect(updatedList).toHaveTextContent("Changed");
      expect(within(updatedList).getByRole("switch", { name: "Approve Chart" })).toHaveAttribute(
        "aria-checked",
        "false",
      );
    });
  });
});

describe("Settings backend-aware wording", () => {
  it("uses neutral storage wording when backend is s3", () => {
    const dialog = renderSettings({ backend: "s3", pendingSyncCount: 0 });
    showSection(dialog, "Sync & Storage");
    expect(
      within(dialog).getByText("Cached folders and notes on this device; reloaded from storage."),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear local cache" }));
    expect(
      within(dialog).getByText("Clear the cache and reload the vault from storage?"),
    ).toBeInTheDocument();
    expect(dialog.textContent).not.toMatch(/Drive/i);
  });

  it("uses neutral pending-sync wording when backend is s3", () => {
    const dialog = renderSettings({ backend: "s3", pendingSyncCount: 1 });
    showSection(dialog, "Sync & Storage");
    expect(
      within(dialog).getByText("Wait until every note is saved to storage before clearing."),
    ).toBeInTheDocument();
    showSection(dialog, "Vault");
    expect(within(dialog).getByRole("button", { name: "Change vault…" })).toHaveAttribute(
      "title",
      "Wait until every note is saved to storage before changing vault.",
    );
  });

  it("keeps Drive wording when backend is drive or omitted", () => {
    for (const backend of [undefined, "drive"] as const) {
      const { unmount } = render(
        <SettingsDialog
          open
          onClose={vi.fn()}
          vaultName="Notes"
          onChangeVault={vi.fn()}
          theme="system"
          onThemeChange={vi.fn()}
          cloudSync={false}
          vaultPinned={false}
          onPinVaultChange={vi.fn()}
          pendingSyncCount={0}
          onClearCache={vi.fn(async () => {})}
          backend={backend}
        />,
      );
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      showSection(dialog, "Sync & Storage");
      expect(
        within(dialog).getByText("Cached folders and notes on this device; reloaded from Drive."),
      ).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Clear local cache" }));
      expect(
        within(dialog).getByText("Clear the cache and reload the vault from Drive?"),
      ).toBeInTheDocument();
      unmount();

      const pending = render(
        <SettingsDialog
          open
          onClose={vi.fn()}
          vaultName="Notes"
          onChangeVault={vi.fn()}
          theme="system"
          onThemeChange={vi.fn()}
          cloudSync={false}
          vaultPinned={false}
          onPinVaultChange={vi.fn()}
          pendingSyncCount={1}
          onClearCache={vi.fn(async () => {})}
          backend={backend}
        />,
      );
      const pendingDialog = screen.getByRole("dialog", { name: "Settings" });
      showSection(pendingDialog, "Sync & Storage");
      expect(
        within(pendingDialog).getByText("Wait until every note is saved to Drive before clearing."),
      ).toBeInTheDocument();
      showSection(pendingDialog, "Vault");
      expect(within(pendingDialog).getByRole("button", { name: "Change vault…" })).toHaveAttribute(
        "title",
        "Wait until every note is saved to Drive before changing vault.",
      );
      pending.unmount();
    }
  });

  it("passes session.backend from App to SettingsDialog", async () => {
    vault({ backend: "s3" });
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    const dialog = await openSettingsFromAccount();
    showSection(dialog, "Sync & Storage");
    expect(
      within(dialog).getByText("Cached folders and notes on this device; reloaded from storage."),
    ).toBeInTheDocument();
  });
});

describe("export attachment tags (#119)", () => {
  it("shows the export action when backend is drive or omitted and hides it on s3", () => {
    for (const backend of [undefined, "drive"] as const) {
      const { unmount } = render(
        <SettingsDialog
          open
          onClose={vi.fn()}
          vaultName="Notes"
          onChangeVault={vi.fn()}
          theme="system"
          onThemeChange={vi.fn()}
          cloudSync={false}
          vaultPinned={false}
          onPinVaultChange={vi.fn()}
          pendingSyncCount={0}
          onClearCache={vi.fn(async () => {})}
          backend={backend}
        />,
      );
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      showSection(dialog, "Vault");
      expect(within(dialog).getByRole("button", { name: "Export tags" })).toBeInTheDocument();
      unmount();
    }

    const s3Dialog = renderSettings({ backend: "s3" });
    showSection(s3Dialog, "Vault");
    expect(within(s3Dialog).queryByRole("button", { name: "Export tags" })).toBeNull();
  });

  it("POSTs to /api/attachments/export-tags with the configured folder and reports the result", async () => {
    const requests: string[] = [];
    let callCount = 0;
    server.use(
      http.post("/api/attachments/export-tags", ({ request }) => {
        const url = new URL(request.url);
        requests.push(`${url.pathname}${url.search}`);
        callCount += 1;
        if (callCount === 1) {
          return HttpResponse.json({ folderId: "att-id", exported: 3, changed: true });
        }
        return HttpResponse.json({ folderId: "att-id", exported: 3, changed: false });
      }),
    );

    updateSettings({ attachmentsFolder: "Assets/Images" });
    const dialog = renderSettings({ backend: "drive" });
    showSection(dialog, "Vault");

    const button = within(dialog).getByRole("button", { name: "Export tags" });
    fireEvent.click(button);

    await vi.waitFor(() => {
      expect(within(dialog).getByTestId("export-attachment-tags-status")).toHaveTextContent(
        "Exported tags for 3 images to Assets/Images/.markyard-attachments.json.",
      );
    });
    expect(within(dialog).getByTestId("export-attachment-tags-status")).toHaveAttribute(
      "role",
      "status",
    );
    expect(requests).toEqual(["/api/attachments/export-tags?folder=Assets%2FImages"]);

    // Second click reports already up to date.
    fireEvent.click(button);
    await vi.waitFor(() => {
      expect(within(dialog).getByTestId("export-attachment-tags-status")).toHaveTextContent(
        "Assets/Images/.markyard-attachments.json is already up to date (3 images).",
      );
    });
  });

  it("reports missing folder and server errors in the status line", async () => {
    let callCount = 0;
    server.use(
      http.post("/api/attachments/export-tags", () => {
        callCount += 1;
        if (callCount === 1) {
          return HttpResponse.json({ folderId: null, exported: 0, changed: false });
        }
        return HttpResponse.json(
          {
            code: "invalid_request",
            message: ".markyard-attachments.json is not valid JSON and was not modified.",
          },
          { status: 400 },
        );
      }),
    );

    const dialog = renderSettings({ backend: "drive" });
    showSection(dialog, "Vault");
    const button = within(dialog).getByRole("button", { name: "Export tags" });

    fireEvent.click(button);
    await vi.waitFor(() => {
      expect(within(dialog).getByTestId("export-attachment-tags-status")).toHaveTextContent(
        "No “_attachments” folder found.",
      );
    });

    fireEvent.click(button);
    await vi.waitFor(() => {
      expect(within(dialog).getByTestId("export-attachment-tags-status")).toHaveTextContent(
        ".markyard-attachments.json is not valid JSON and was not modified.",
      );
    });
  });

  it("disables the export action while offline", () => {
    const onLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    try {
      const dialog = renderSettings({ backend: "drive" });
      showSection(dialog, "Vault");
      expect(within(dialog).getByRole("button", { name: "Export tags" })).toBeDisabled();
    } finally {
      if (onLine) Object.defineProperty(navigator, "onLine", onLine);
      else Reflect.deleteProperty(navigator, "onLine");
    }
  });
});
