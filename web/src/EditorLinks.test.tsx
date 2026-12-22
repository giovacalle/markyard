import "@testing-library/jest-dom/vitest";
import { forceParsing } from "@codemirror/language";
import { EditorSelection, EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { Editor } from "./components/Editor";
import { type PkmApi, PkmContext } from "./pkm";
import { resetSettings } from "./settings";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  resetSettings();
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

const RICH_PREVIEW = {
  url: "https://example.com/post",
  finalUrl: "https://example.com/post",
  hostname: "example.com",
  title: "Example post",
  description: "A short description of the post.",
  siteName: "Example",
  image: "/api/link-preview/image?url=https%3A%2F%2Fexample.com%2Fog.png",
  favicon: "/api/link-preview/image?url=https%3A%2F%2Fexample.com%2Ffavicon.ico",
};

function makePkm(overrides: Partial<PkmApi> = {}): PkmApi {
  return {
    notes: [
      {
        id: "n-current",
        name: "Current.md",
        folderId: "f-notes",
        path: ["Notes"],
        modifiedTime: "",
      },
      { id: "n-guide", name: "Guide.md", folderId: "f-notes", path: ["Notes"], modifiedTime: "" },
      { id: "n-root", name: "Root.md", folderId: "root", path: [], modifiedTime: "" },
    ],
    currentFileId: "n-current",
    vaultPinned: false,
    openNote: vi.fn(),
    createNote: vi.fn(),
    loadTemplates: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

function mountEditor(initialText: string, pkm: PkmApi = makePkm()) {
  const client = new QueryClient();
  const result = render(
    <QueryClientProvider client={client}>
      <PkmContext.Provider value={pkm}>
        <Editor initialText={initialText} onChange={vi.fn()} />
      </PkmContext.Provider>
    </QueryClientProvider>,
  );
  const shadow = result.getByTestId("editor-host").shadowRoot!;
  const textbox = shadow.querySelector<HTMLElement>('[role="textbox"]')!;
  const view = EditorView.findFromDOM(textbox)!;
  act(() => {
    forceParsing(view, view.state.doc.length, 5_000);
    view.dispatch({});
  });
  return { view, shadow, pkm, ...result };
}

describe("Editor live links", () => {
  it("renders concealed external links as new-tab anchors and opens a HoverCard preview on hover", async () => {
    server.use(http.get("/api/link-preview", () => HttpResponse.json(RICH_PREVIEW)));
    const { view, shadow } = mountEditor(
      "Intro\nRead [the post](https://example.com/post) today.\n",
    );

    const link = within(view.dom).getByRole("link", { name: "the post" });
    expect(link).toHaveAttribute("href", "https://example.com/post");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");

    fireEvent.pointerEnter(link, { pointerType: "mouse" });
    const card = await screen.findByLabelText("Link preview");
    expect(await within(card).findByText("Example post")).toBeInTheDocument();
    expect(within(card).getByText("A short description of the post.")).toBeInTheDocument();

    // Moving the cursor into the link reveals the source and hides the anchor.
    act(() => {
      view.dispatch({
        selection: EditorSelection.cursor(view.state.doc.toString().indexOf("the post")),
      });
    });
    expect(shadow.querySelectorAll(".cm-line")[1].textContent).toBe(
      "Read [the post](https://example.com/post) today.",
    );
    expect(within(view.dom).queryByRole("link", { name: "the post" })).toBeNull();
  });

  it("opens existing wikilinks, creates missing wikilinks, and opens relative .md links on click", () => {
    const pkm = makePkm();
    const { view } = mountEditor(
      "Intro\nSee [[Guide#Setup]], [[Brand New]], [Guide Link](Guide.md#intro), and [Missing](Nope.md)\n",
      pkm,
    );

    const existingWiki = within(view.dom).getByRole("link", { name: "Guide › Setup" });
    fireEvent.click(existingWiki);
    expect(pkm.openNote).toHaveBeenCalledWith("n-guide", { heading: "Setup" });

    const missingWiki = within(view.dom).getByRole("button", { name: "Brand New" });
    fireEvent.click(missingWiki);
    expect(pkm.createNote).toHaveBeenCalledWith("Brand New");

    vi.mocked(pkm.openNote).mockClear();
    const relLink = within(view.dom).getByRole("link", { name: "Guide Link" });
    fireEvent.click(relLink);
    expect(pkm.openNote).toHaveBeenCalledWith("n-guide", { heading: "intro" });

    expect(within(view.dom).queryByRole("link", { name: "Missing" })).toBeNull();
    expect(within(view.dom).getByText("Missing")).toHaveClass("wikilink-unresolved");
  });

  it("opens revealed links on Cmd/Ctrl+click and keeps plain clicks cursor-only", () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const pkm = makePkm();
    const doc = "Read [the post](https://example.com/post) and [[Guide]]";
    const { view } = mountEditor(doc, pkm);

    // Move cursor into the external link to reveal its source.
    act(() => {
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("the post")) });
    });
    const postText = within(view.dom).getByText("the post");

    fireEvent.mouseDown(postText, { button: 0 });
    expect(openSpy).not.toHaveBeenCalled();

    fireEvent.mouseDown(postText, { button: 0, metaKey: true });
    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com/post",
      "_blank",
      "noopener,noreferrer",
    );

    openSpy.mockClear();
    fireEvent.mouseDown(postText, { button: 0, ctrlKey: true });
    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com/post",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("upgrades a bare URL alone on a line into a bookmark card once preview metadata arrives", async () => {
    server.use(
      http.get("/api/link-preview", () =>
        HttpResponse.json({ ...RICH_PREVIEW, url: "https://example.com/article" }),
      ),
    );
    const { view, shadow } = mountEditor("Intro\n\nhttps://example.com/article\n\nOutro");

    const card = await within(view.dom).findByTestId("link-bookmark");
    expect(card).toHaveAttribute("href", "https://example.com/article");
    expect(card).toHaveAttribute("target", "_blank");
    expect(within(card).getByText("Example post")).toBeInTheDocument();

    // Moving the cursor onto the URL line reveals the source URL.
    act(() => {
      view.dispatch({
        selection: EditorSelection.cursor(view.state.doc.toString().indexOf("https://example.com")),
      });
    });
    expect(within(view.dom).queryByTestId("link-bookmark")).toBeNull();
    expect(shadow.querySelectorAll(".cm-line")[2].textContent).toBe("https://example.com/article");
  });

  it("shows a blocked fallback widget for external Markdown and embed images without rendering an <img>", () => {
    const { shadow } = mountEditor(
      [
        "Intro",
        "![Remote Logo](https://example.com/logo.png)",
        "![](https://example.com/empty.png)",
        "![[https://example.com/embed.png]]",
      ].join("\n"),
    );

    expect(shadow.querySelector(".cm-image-preview img")).toBeNull();
    const fallbacks = Array.from(shadow.querySelectorAll(".cm-image-preview-missing")).map(
      (el) => el.textContent,
    );
    expect(fallbacks).toEqual([
      "Image blocked: Remote Logo",
      "Image blocked: image",
      "Image blocked: embed.png",
    ]);
  });

  it("does not turn [^1] footnotes or > [!note] callouts into links", () => {
    const { view, shadow } = mountEditor("Intro\nSee [^1]\n> [!note] Info\n[^1]: Note text\n");

    expect(within(view.dom).queryAllByRole("link")).toEqual([]);
    expect(shadow.querySelector(".cm-md-link")).toBeNull();
    expect(
      shadow.querySelectorAll(".cm-line")[1].querySelector("sup.cm-md-footnote-ref")?.textContent,
    ).toBe("1");
    expect(
      shadow.querySelectorAll(".cm-line")[2].querySelector(".cm-md-callout-title")?.textContent,
    ).toBe("Info");
  });

  it("keeps links and wikilinks clickable when EditorState.readOnly is true", () => {
    const pkm = makePkm();
    const { view } = mountEditor(
      "Intro\nOpen [[Guide]] and [[New Note]] and [Post](https://example.com/post)\n",
      pkm,
    );

    act(() => {
      view.dispatch({ effects: StateEffect.appendConfig.of(EditorState.readOnly.of(true)) });
    });
    expect(view.state.readOnly).toBe(true);

    fireEvent.click(within(view.dom).getByRole("link", { name: "Guide" }));
    expect(pkm.openNote).toHaveBeenCalledWith("n-guide", { heading: undefined });

    fireEvent.click(within(view.dom).getByRole("button", { name: "New Note" }));
    expect(pkm.createNote).toHaveBeenCalledWith("New Note");

    const external = within(view.dom).getByRole("link", { name: "Post" });
    expect(external).toHaveAttribute("href", "https://example.com/post");
    expect(external).toHaveAttribute("target", "_blank");
  });
});
