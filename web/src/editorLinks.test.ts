import { defaultKeymap, history } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { defaultHighlightStyle, ensureSyntaxTree, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { concealMarkup } from "./concealMarkup";
import { matchCodeLanguage } from "./editorCodeLanguages";
import { type EditorLinkSlot, editorLinks, editorPkm } from "./editorLinks";
import { WidgetSlotRegistry } from "./editorWidgetSlots";
import type { PkmApi } from "./pkm";

let activeViews: EditorView[] = [];

afterEach(() => {
  for (const view of activeViews) {
    view.destroy();
  }
  activeViews = [];
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function mountView(
  doc: string,
  selection: EditorSelection | number = 0,
  options: {
    registry?: WidgetSlotRegistry<EditorLinkSlot>;
    pkm?: PkmApi | null;
    extra?: readonly Extension[];
  } = {},
): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const state = EditorState.create({
    doc,
    selection: typeof selection === "number" ? EditorSelection.cursor(selection) : selection,
    extensions: [
      history(),
      yamlFrontmatter({
        content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
      }),
      syntaxHighlighting(defaultHighlightStyle),
      concealMarkup,
      editorLinks({ registry: options.registry }),
      ...(options.pkm !== undefined ? [editorPkm.of(options.pkm)] : []),
      keymap.of(defaultKeymap),
      ...(options.extra ?? []),
    ],
  });
  const view = new EditorView({ state, parent });
  activeViews.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
  view.dispatch({});
  return view;
}

function lineTexts(view: EditorView): string[] {
  return Array.from(view.contentDOM.querySelectorAll(".cm-line")).map(
    (line) => line.textContent ?? "",
  );
}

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
      { id: "n-root", name: "RootNote.md", folderId: "root", path: [], modifiedTime: "" },
    ],
    currentFileId: "n-current",
    vaultPinned: false,
    openNote: vi.fn(),
    createNote: vi.fn(),
    loadTemplates: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

function mouseDownOnText(view: EditorView, text: string, init: MouseEventInit = {}): MouseEvent {
  const walker = document.createTreeWalker(view.contentDOM, NodeFilter.SHOW_TEXT);
  let target: Node | null = null;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node.textContent?.includes(text)) {
      target = node.parentElement ?? node;
      break;
    }
  }
  if (target === null) {
    throw new Error(`Could not find text "${text}" in editor DOM`);
  }
  const event = new MouseEvent("mousedown", {
    bubbles: true,
    cancelable: true,
    button: 0,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

describe("editorLinks", () => {
  it("conceals [label](url) syntax off-cursor and reveals it when the cursor enters", () => {
    const doc = "Intro\nVisit [Example](https://example.com) today.\nOutro";
    const view = mountView(doc, doc.indexOf("Intro"));

    expect(lineTexts(view)[1]).toBe("Visit Example today.");
    const anchor = view.contentDOM.querySelector<HTMLAnchorElement>("a.cm-md-link");
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute("href")).toBe("https://example.com");
    expect(anchor?.getAttribute("target")).toBe("_blank");
    expect(anchor?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(anchor?.textContent).toBe("Example");

    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Example")) });
    expect(lineTexts(view)[1]).toBe("Visit [Example](https://example.com) today.");
    expect(view.contentDOM.querySelector("a.cm-md-link")).toBeNull();

    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Outro")) });
    expect(lineTexts(view)[1]).toBe("Visit Example today.");
    expect(view.contentDOM.querySelector("a.cm-md-link")).not.toBeNull();
  });

  it("conceals angle-bracketed URLs and links with titles", () => {
    const doc = 'Intro\nRead [Docs](<https://example.com/my page> "Title")\n';
    const view = mountView(doc, 0);

    expect(lineTexts(view)[1]).toBe("Read Docs");
    const anchor = view.contentDOM.querySelector<HTMLAnchorElement>("a.cm-md-link");
    expect(anchor?.getAttribute("href")).toBe("https://example.com/my page");
    expect(anchor?.getAttribute("title")).toBe("Title");
  });

  it("conceals wikilinks with headings and aliases and skips code, frontmatter, and embeds", () => {
    const doc = [
      "---",
      "see: [[Frontmatter]]",
      "---",
      "Intro",
      "Links: [[Guide]], [[Guide#Setup]], [[Guide|My Guide]], [[#Top]]",
      "Skip: `[[Code]]` and ![[pixel.png]] and ![[NoteEmbed]]",
      "```",
      "[[Fenced]]",
      "```",
    ].join("\n");
    const view = mountView(doc, doc.indexOf("Intro"));

    const texts = lineTexts(view);
    expect(texts[1]).toBe("see: [[Frontmatter]]");
    expect(texts[4]).toBe("Links: Guide, Guide › Setup, My Guide, Top");
    expect(texts[5]).toBe("Skip: [[Code]] and ![[pixel.png]] and ![[NoteEmbed]]");
    expect(texts[7]).toBe("[[Fenced]]");

    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("My Guide")) });
    expect(lineTexts(view)[4]).toBe("Links: Guide, Guide › Setup, [[Guide|My Guide]], Top");
  });

  it("does not treat footnotes [^1], callouts > [!note], or wikilinks as Markdown links", () => {
    const doc = [
      "Intro",
      "See [^1] here.",
      "> [!note] Heads up",
      "[[Guide]]",
      "[^1]: Footnote body",
    ].join("\n");
    const registry = new WidgetSlotRegistry<EditorLinkSlot>();
    const view = mountView(doc, 0, { registry });

    const texts = lineTexts(view);
    expect(texts[1]).toBe("See [^1] here.");
    expect(texts[2]).toBe("[!note] Heads up");
    expect(texts[4]).toBe("[^1]: Footnote body");

    const kinds = registry.getSnapshot().map((slot) => slot.data.kind);
    expect(kinds).toEqual(["wikilink"]);
  });

  it("opens revealed external, relative .md, and wikilinks on Cmd/Ctrl+click but not plain click", () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const pkm = makePkm();
    const doc = [
      "See [Example](https://example.com)",
      "Open [Guide](Guide.md#setup)",
      "Jump [[Guide#Intro]]",
      "Create [[Missing Note]]",
    ].join("\n");

    const view = mountView(doc, doc.indexOf("Example"), { pkm });

    // Plain click inside revealed source only places the cursor.
    mouseDownOnText(view, "Example");
    expect(openSpy).not.toHaveBeenCalled();

    // Cmd+click and Ctrl+click open external link.
    const cmdEvent = mouseDownOnText(view, "Example", { metaKey: true });
    expect(cmdEvent.defaultPrevented).toBe(true);
    expect(openSpy).toHaveBeenCalledWith("https://example.com", "_blank", "noopener,noreferrer");

    openSpy.mockClear();
    const ctrlEvent = mouseDownOnText(view, "Example", { ctrlKey: true });
    expect(ctrlEvent.defaultPrevented).toBe(true);
    expect(openSpy).toHaveBeenCalledWith("https://example.com", "_blank", "noopener,noreferrer");

    // Relative .md link in revealed source.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Guide.md")) });
    mouseDownOnText(view, "Guide.md", { metaKey: true });
    expect(pkm.openNote).toHaveBeenCalledWith("n-guide", { heading: "setup" });

    // Existing wikilink in revealed source.
    vi.mocked(pkm.openNote).mockClear();
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("[[Guide#Intro]]") + 2) });
    mouseDownOnText(view, "Guide#Intro", { ctrlKey: true });
    expect(pkm.openNote).toHaveBeenCalledWith("n-guide", { heading: "Intro" });

    // Missing wikilink in revealed source creates the note.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Missing Note")) });
    mouseDownOnText(view, "Missing Note", { metaKey: true });
    expect(pkm.createNote).toHaveBeenCalledWith("Missing Note");
  });

  it("keeps links concealed at the cursor and still opens un-concealed links on Cmd/Ctrl+click when EditorState.readOnly is true", () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const pkm = makePkm();
    const doc = "See [Example](https://example.com) and [Multi\nline](https://example.com/multi)";
    const view = mountView(doc, doc.indexOf("Example"), {
      pkm,
      extra: [EditorState.readOnly.of(true)],
    });

    // Single-line link at the cursor stays concealed as a clickable anchor in read-only.
    const anchor = view.contentDOM.querySelector<HTMLAnchorElement>("a.cm-md-link");
    expect(anchor?.getAttribute("href")).toBe("https://example.com");
    expect(anchor?.textContent).toBe("Example");

    // A multi-line link stays raw source and still opens on Cmd/Ctrl+click in read-only.
    mouseDownOnText(view, "Multi", { metaKey: true });
    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com/multi",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("mounts a block bookmark slot for a bare external URL alone on a paragraph line and reveals it on cursor", () => {
    const doc = [
      "Intro",
      "",
      "https://example.com/article",
      "",
      "[Labeled](https://example.com/labeled)",
      "",
      "Inline https://example.com/inline text",
    ].join("\n");
    const registry = new WidgetSlotRegistry<EditorLinkSlot>();
    const view = mountView(doc, 0, { registry });

    const slots = registry.getSnapshot().map((slot) => slot.data);
    expect(slots).toEqual([
      { kind: "bookmark", url: "https://example.com/article" },
      { kind: "link", href: "https://example.com/labeled", label: "Labeled", title: undefined },
      {
        kind: "link",
        href: "https://example.com/inline",
        label: "https://example.com/inline",
        title: undefined,
      },
    ]);

    // Cursor onto the bare URL line unmounts the bookmark and shows source.
    view.dispatch({
      selection: EditorSelection.cursor(doc.indexOf("https://example.com/article")),
    });
    expect(registry.getSnapshot().some((slot) => slot.data.kind === "bookmark")).toBe(false);
    expect(lineTexts(view)[2]).toBe("https://example.com/article");
  });

  it("WidgetSlotRegistry deduplicates unchanged mounts and preserves slot keys", () => {
    const registry = new WidgetSlotRegistry<{ id: string }>();
    const listener = vi.fn();
    const unsubscribe = registry.subscribe(listener);
    const el = document.createElement("span");

    registry.mount(el, { id: "a" }, (p, n) => p.id === n.id);
    expect(listener).toHaveBeenCalledTimes(1);
    const firstKey = registry.getSnapshot()[0].key;

    registry.mount(el, { id: "a" }, (p, n) => p.id === n.id);
    expect(listener).toHaveBeenCalledTimes(1);

    registry.mount(el, { id: "b" }, (p, n) => p.id === n.id);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(registry.getSnapshot()[0].key).toBe(firstKey);
    expect(registry.getSnapshot()[0].data).toEqual({ id: "b" });

    registry.unmount(el);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(registry.getSnapshot()).toEqual([]);

    unsubscribe();
  });

  it("keeps links, wikilinks, and bare-URL bookmarks concealed at the cursor in read-only and toggles immediately via Compartment", () => {
    const readOnlyCompartment = new Compartment();
    const doc = "See [Example](https://example.com) and [[Guide]]\n\nhttps://example.com/solo";
    const registry = new WidgetSlotRegistry<EditorLinkSlot>();
    const view = mountView(doc, doc.indexOf("https://example.com/solo"), {
      registry,
      extra: [readOnlyCompartment.of(EditorState.readOnly.of(false))],
    });

    // Cursor on the only bare URL means bookmarkField starts with size 0.
    expect(registry.getSnapshot().some((slot) => slot.data.kind === "bookmark")).toBe(false);

    // Locking via Compartment conceals the bare-URL bookmark even from bookmarkField size 0.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
    });
    expect(registry.getSnapshot().some((slot) => slot.data.kind === "bookmark")).toBe(true);

    // Moving selection across link and wikilink in read-only keeps both concealed.
    view.dispatch({
      selection: EditorSelection.range(doc.indexOf("Example"), doc.indexOf("Guide") + 3),
    });
    expect(
      registry
        .getSnapshot()
        .map((slot) => slot.data.kind)
        .sort(),
    ).toEqual(["bookmark", "link", "wikilink"]);

    // Unlocking via Compartment reveals link and wikilink immediately with no selection or doc change.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(false)),
    });
    expect(registry.getSnapshot().map((slot) => slot.data.kind)).toEqual(["bookmark"]);
    expect(lineTexts(view)[0]).toBe("See [Example](https://example.com) and [[Guide]]");

    // Locking again re-conceals link and wikilink immediately with no selection or doc change.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
    });
    expect(
      registry
        .getSnapshot()
        .map((slot) => slot.data.kind)
        .sort(),
    ).toEqual(["bookmark", "link", "wikilink"]);
  });
});
