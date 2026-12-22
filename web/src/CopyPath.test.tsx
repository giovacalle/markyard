import { fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { App } from "./App";
import type { DriveNode } from "./api";
import { isNoteLocked } from "./lockedNotes";

const server = setupServer();
const writeText = vi.fn((_text: string) => Promise.resolve());

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

beforeEach(() => {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

afterEach(() => {
  server.resetHandlers();
  writeText.mockClear();
  Reflect.deleteProperty(navigator, "clipboard");
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";

function node(id: string, name: string, kind: DriveNode["kind"]): DriveNode {
  return { id, name, kind, modifiedTime: MODIFIED };
}

function nestedDrive() {
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "My Drive Notes", "folder"))),
    http.get("/api/folders/root-id/children", () =>
      HttpResponse.json({
        nodes: [node("projects", "0Projects", "folder"), node("top", "top.md", "markdown")],
      }),
    ),
    http.get("/api/folders/projects/children", () =>
      HttpResponse.json({ nodes: [node("dn", "drive-notes", "folder")] }),
    ),
    http.get("/api/folders/dn/children", () =>
      HttpResponse.json({ nodes: [node("readme", "README.md", "markdown")] }),
    ),
  );
}

async function expandFolder(name: string) {
  const item = await screen.findByRole("treeitem", { name: new RegExp(name) });
  fireEvent.click(within(item).getByText(name));
}

describe("Copy path in the file tree", () => {
  it("copies a nested folder's path without the root folder's name and confirms it", async () => {
    nestedDrive();
    render(<App />);
    await expandFolder("0Projects");
    await screen.findByRole("treeitem", { name: /drive-notes/ });

    fireEvent.click(screen.getByRole("button", { name: "Actions for drive-notes" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy path" }));

    expect(writeText).toHaveBeenCalledWith("0Projects/drive-notes");
    // Choosing the item keeps the menu open so the confirmation is visible inside it.
    const menu = screen.getByRole("menu");
    expect(await within(menu).findByRole("menuitem", { name: "Copied" })).toBeInTheDocument();
    // The confirmation is brief: the popover closes by itself.
    await vi.waitFor(() =>
      expect(screen.queryByRole("menuitem", { name: "Copied" })).not.toBeInTheDocument(),
    );
  });

  it("copies a note's path from the right-click menu", async () => {
    nestedDrive();
    render(<App />);
    await expandFolder("0Projects");
    await expandFolder("drive-notes");
    const readme = await screen.findByRole("treeitem", { name: /README\.md/ });

    fireEvent.contextMenu(within(readme).getByText("README.md"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy path" }));

    expect(writeText).toHaveBeenCalledWith("0Projects/drive-notes/README.md");
    expect(await screen.findByRole("menuitem", { name: "Copied" })).toBeInTheDocument();
  });

  it("copies a top-level note as just its name", async () => {
    nestedDrive();
    render(<App />);
    await screen.findByRole("treeitem", { name: /top\.md/ });

    fireEvent.click(screen.getByRole("button", { name: "Actions for top.md" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy path" }));

    expect(writeText).toHaveBeenCalledWith("top.md");
  });

  it("toggles Lock note and Unlock note on files in the tree menu, and omits it on folders", async () => {
    nestedDrive();
    render(<App />);
    await screen.findByRole("treeitem", { name: /top\.md/ });

    // Folders do not have a Lock/Unlock note menu item.
    fireEvent.click(screen.getByRole("button", { name: "Actions for 0Projects" }));
    expect(await screen.findByRole("menuitem", { name: "Copy path" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /Lock note|Unlock note/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // File menu locks and updates its label to Unlock note on the next open.
    fireEvent.click(screen.getByRole("button", { name: "Actions for top.md" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Lock note" }));
    expect(isNoteLocked("top")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Actions for top.md" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Unlock note" }));
    expect(isNoteLocked("top")).toBe(false);
  });
});
