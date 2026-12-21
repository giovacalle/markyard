import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { useState } from "react";
import { App } from "./App";
import { Editor } from "./components/Editor";
import { DescriptionTooltip } from "./components/IconTooltip";
import { resetSettings } from "./settings";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  vi.useRealTimers();
  server.resetHandlers();
  resetSettings();
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-01T10:00:00.000Z";
const LONG_NAME = "A very long meeting note title that the sidebar cuts off.md";

function node(id: string, name: string, kind: "folder" | "markdown" | "other") {
  return { id, name, kind, modifiedTime: MODIFIED };
}

function signedInWithRootNodes(nodes: ReturnType<typeof node>[]) {
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/:id/children", () => HttpResponse.json({ nodes })),
    http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "1" })),
  );
}

/** jsdom has no layout: make the name report the widths of a cut-off (or fitting) label. */
function layOut(name: HTMLElement, { cutOff }: { cutOff: boolean }) {
  Object.defineProperty(name, "clientWidth", { configurable: true, value: 120 });
  Object.defineProperty(name, "scrollWidth", { configurable: true, value: cutOff ? 300 : 120 });
}

/** A tooltip's text without the bidi isolates ui-sdk puts around shortcut keys. */
function tooltipText(tooltip: HTMLElement): string {
  return (tooltip.textContent ?? "").replace(/[\u2066\u2069]/g, "");
}

/** ui-sdk tooltips open at once from keyboard focus: a Tab press sets keyboard modality first. */
function keyboardFocus(element: HTMLElement) {
  fireEvent.keyDown(document.body, { key: "Tab" });
  act(() => {
    element.focus();
  });
}

describe("file tree row names", () => {
  it("shows a cut-off name in full after the pointer rests on it, and hides it on leave", async () => {
    signedInWithRootNodes([node("1", LONG_NAME, "markdown")]);
    render(<App />);
    const name = await screen.findByText(LONG_NAME);
    layOut(name, { cutOff: true });

    vi.useFakeTimers();
    fireEvent.pointerEnter(name, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(599);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("tooltip")).toHaveTextContent(LONG_NAME);

    fireEvent.pointerLeave(name, { pointerType: "mouse" });
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("shows no tooltip for a name that fits, and keeps rows free of tooltip ARIA", async () => {
    signedInWithRootNodes([node("1", "short.md", "markdown")]);
    render(<App />);
    const name = await screen.findByText("short.md");
    layOut(name, { cutOff: false });

    vi.useFakeTimers();
    fireEvent.pointerEnter(name, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    const row = screen.getByRole("treeitem", { name: "short.md" });
    expect(row.querySelector("[aria-describedby], [aria-labelledby]")).toBeNull();
  });
});

describe("file tree row hints", () => {
  /** Rests the mouse on an element for the tooltip delay. */
  function hover(element: HTMLElement) {
    fireEvent.pointerEnter(element, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(600);
    });
  }

  it("hints the row menus on hover in the tree's one tooltip, keeping their names and rows free of tooltip ARIA", async () => {
    signedInWithRootNodes([node("f", "Projects", "folder"), node("1", "todo.md", "markdown")]);
    render(<App />);
    const fileMenu = await screen.findByRole("button", { name: "Actions for todo.md" });
    const folderMenu = screen.getByRole("button", { name: "Actions for Projects" });

    vi.useFakeTimers();
    for (const [trigger, hint] of [
      [fileMenu, "More actions"],
      [folderMenu, "Folder actions"],
    ] as const) {
      expect(trigger).not.toHaveAttribute("title");
      hover(trigger);
      expect(screen.getByRole("tooltip")).toHaveTextContent(hint);
      fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
      expect(screen.queryByRole("tooltip")).toBeNull();
      expect(trigger).toHaveAccessibleName(trigger.getAttribute("aria-label") ?? "");
      const row = trigger.closest<HTMLElement>('[role="treeitem"]');
      expect(row?.querySelector("[aria-describedby], [aria-labelledby]")).toBeNull();
    }
  });

  it("explains the duplicate name badge on hover", async () => {
    signedInWithRootNodes([node("1", "notes.md", "markdown"), node("2", "notes.md", "folder")]);
    render(<App />);
    const [badge] = await screen.findAllByText("Duplicate name");

    vi.useFakeTimers();
    hover(badge);
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Another item in this folder has this name. Rename one to tell them apart.",
    );
  });
});

/** Renders the editor with a stand-in for the note header row its formatting toolbar renders into. */
function EditorWithToolbarRow() {
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div ref={setRow} />
      <Editor initialText="Body" onChange={() => {}} toolbarContainer={row} />
    </>
  );
}

describe("editor toolbar", () => {
  it("shows each formatting shortcut in its tooltip, out of the button's name", async () => {
    render(<EditorWithToolbarRow />);
    const toolbar = screen.getByRole("toolbar", { name: "Markdown formatting" });
    for (const [name, keys, aria] of [
      ["Bold", "Ctrl+B", "Control+B"],
      ["Inline code", "Ctrl+E", "Control+E"],
      ["Link", "Ctrl+Shift+K", "Control+Shift+K"],
    ]) {
      const button = within(toolbar).getByRole("button", { name });
      expect(button).not.toHaveAttribute("title");
      expect(button).toHaveAttribute("aria-keyshortcuts", aria);
      keyboardFocus(button);
      expect(tooltipText(await screen.findByRole("tooltip"))).toBe(`${name}${keys}`);
    }
  });

  it("explains the writing modes in their tooltips and accessible descriptions", async () => {
    render(<EditorWithToolbarRow />);
    const focus = screen.getByRole("button", { name: "Focus mode" });
    expect(focus).toHaveAttribute("aria-pressed", "false");
    expect(focus).toHaveAccessibleDescription("Dims everything but the current paragraph");
    keyboardFocus(focus);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Focus modeDims everything but the current paragraph",
    );
  });
});

describe("icon buttons", () => {
  it("names the sync button with a tooltip that shows the live sync status", async () => {
    signedInWithRootNodes([]);
    render(<App />);
    const sidebar = await screen.findByRole("complementary", { name: "Sidebar" });
    const sync = within(sidebar).getByRole("button", { name: /^Sync status: / });
    expect(sync).not.toHaveAttribute("title");

    keyboardFocus(sync);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent(/^Sync status: /);
    expect(sync).toHaveAccessibleName(tooltip.textContent ?? "");
  });

  it("names the sidebar and file-list buttons with their tooltips, keeping hints out of the name", async () => {
    signedInWithRootNodes([]);
    render(<App />);
    const sidebar = await screen.findByRole("complementary", { name: "Sidebar" });

    for (const name of ["Collapse sidebar", "Collapse all folders", "New folder"]) {
      const button = await within(sidebar).findByRole("button", { name });
      expect(button).not.toHaveAttribute("title");
      expect(button).not.toHaveAttribute("aria-label");
      keyboardFocus(button);
      expect(await screen.findByRole("tooltip")).toHaveTextContent(name);
    }

    const collapse = within(sidebar).getByRole("button", { name: "Collapse sidebar" });
    expect(collapse).toHaveAttribute("aria-keyshortcuts", "Control+\\");
    keyboardFocus(collapse);
    expect(tooltipText(await screen.findByRole("tooltip"))).toBe("Collapse sidebarCtrl+\\");

    const sort = within(sidebar).getByRole("button", { name: "Sort descending" });
    expect(sort).toHaveAttribute("aria-pressed", "false");
    keyboardFocus(sort);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Sort descendingZ to A");
  });
});

describe("unavailable controls", () => {
  function Restore({ reason }: { reason: string | undefined }) {
    return (
      <DescriptionTooltip
        description={reason}
        render={<button type="button" aria-disabled={reason !== undefined || undefined} />}
      >
        Restore
      </DescriptionTooltip>
    );
  }

  it("stays focusable and explains why it's unavailable, then drops the reason once usable", async () => {
    const { rerender } = render(<Restore reason="Needs a connection" />);
    const button = screen.getByRole("button", { name: "Restore" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("Needs a connection");
    keyboardFocus(button);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Needs a connection");

    rerender(<Restore reason={undefined} />);
    expect(screen.getByRole("button", { name: "Restore" })).toBe(button);
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).toHaveAccessibleDescription("");
  });
});
