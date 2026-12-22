import { forceParsing, syntaxTreeAvailable } from "@codemirror/language";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { resolveAttachmentRef } from "./attachmentResolver";
import { CapabilitiesContext, DEFAULT_CAPABILITIES } from "./capabilities";
import { Editor } from "./components/Editor";
import { attachmentIdOfUrl } from "./imagePreviews";

function mountEditor(initialText: string) {
  const result = render(<Editor initialText={initialText} onChange={vi.fn()} />);
  const root = result.getByTestId("editor-host").shadowRoot!;
  const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('[role="textbox"]')!)!;
  return { view, root };
}

function parseAll(view: EditorView) {
  let done = false;
  act(() => {
    done = forceParsing(view, view.state.doc.length, 5_000);
  });
  expect(done).toBe(true);
}

const previews = (root: ShadowRoot) =>
  Array.from(root.querySelectorAll<HTMLImageElement>(".cm-image-preview img")).map((img) => [
    img.getAttribute("src"),
    img.alt,
  ]);

describe("attachmentIdOfUrl", () => {
  it("reads blob URLs only", () => {
    expect(attachmentIdOfUrl("/api/files/img-1/blob")).toBe("img-1");
    expect(attachmentIdOfUrl("</api/files/a%2Fb/blob>")).toBe("a/b");
    expect(attachmentIdOfUrl("https://example.com/a.png")).toBeUndefined();
    expect(attachmentIdOfUrl("/api/files/img-1/blob?x=1")).toBeUndefined();
  });
});

describe("editor image previews", () => {
  it("shows a thumbnail under each attachment image and folds its URL", () => {
    const { view, root } = mountEditor(
      'Intro\n\nSee ![Beach](/api/files/img-1/blob) and ![](/api/files/img-2/blob "t")\n',
    );
    parseAll(view);
    expect(previews(root)).toEqual([
      ["/api/files/img-1/thumb?size=800", "Beach"],
      ["/api/files/img-2/thumb?size=800", ""],
    ]);
    const line = root.querySelectorAll(".cm-line")[2];
    expect(line.textContent).toBe("See ![Beach] and ![]");
    expect(line.querySelectorAll(".cm-image-link")).toHaveLength(2);
  });

  it("unfolds the URL while the cursor touches the image, keeping the preview", () => {
    const text = "Intro\n![Beach](/api/files/img-1/blob)\nAfter";
    const { view, root } = mountEditor(text);
    parseAll(view);
    expect(previews(root)).toHaveLength(1);

    act(() => view.dispatch({ selection: EditorSelection.cursor(text.indexOf("Beach")) }));
    expect(root.querySelectorAll(".cm-line")[1].textContent).toBe(
      "![Beach](/api/files/img-1/blob)",
    );
    expect(previews(root)).toHaveLength(1);

    act(() => view.dispatch({ selection: EditorSelection.cursor(text.length) }));
    expect(root.querySelectorAll(".cm-line")[1].textContent).toBe("![Beach]");
  });

  it("follows edits", () => {
    const { view, root } = mountEditor("Intro\n");
    act(() => view.dispatch({ changes: { from: 6, insert: "![Map](/api/files/img-3/blob)" } }));
    parseAll(view);
    expect(previews(root)).toEqual([["/api/files/img-3/thumb?size=800", "Map"]]);
    act(() => view.dispatch({ changes: { from: 6, to: view.state.doc.length } }));
    parseAll(view);
    expect(previews(root)).toEqual([]);
  });

  it("leaves external images, code and front matter alone", () => {
    const { view, root } = mountEditor(
      [
        "---",
        "cover: ![x](/api/files/img-9/blob)",
        "---",
        "![Logo](https://example.com/logo.png)",
        "`![a](/api/files/img-4/blob)`",
        "```",
        "![b](/api/files/img-5/blob)",
        "```",
        "![Real](/api/files/img-6/blob)",
      ].join("\n"),
    );
    parseAll(view);
    expect(syntaxTreeAvailable(view.state, view.state.doc.length)).toBe(true);
    expect(previews(root)).toEqual([["/api/files/img-6/thumb?size=800", "Real"]]);
  });

  it("never loads unsafe or cross-origin image URLs", () => {
    const { view, root } = mountEditor(
      [
        "Intro",
        "![a](javascript:alert(1))",
        "![b](data:text/html,<script>alert(1)</script>)",
        "![c](https://evil.example/x.png)",
        "![d](//evil.example/y.png)",
        "![root-non-legacy](/other/secret.png)",
      ].join("\n\n"),
    );
    parseAll(view);
    expect(root.querySelector("img")).toBeNull();
    const labels = Array.from(root.querySelectorAll(".cm-image-preview-missing")).map((el) =>
      el.getAttribute("aria-label"),
    );
    expect(labels).toEqual([
      "Image blocked: a",
      "Image blocked: b",
      "Image blocked: c",
      "Image blocked: d",
    ]);
  });

  it("labels truncated and unavailable image indexes and resolves S3 attachment ids", () => {
    const T = "2026-11-20T10:00:00.000Z";
    const s3RootId = "VmF1bHQ";
    const s3AttFolderId = "VmF1bHQvX2F0dGFjaG1lbnRz";
    const s3ShotId = "VmF1bHQvX2F0dGFjaG1lbnRzL3Nob3QucG5n";
    const indexes = new Map<string, Parameters<typeof resolveAttachmentRef>[0]>([
      [
        "../_attachments/cut.png",
        {
          ref: "",
          noteDir: ["Notes"],
          index: { rootId: "root", folders: [], files: [], images: [], truncated: true },
          attachmentsFolder: "_attachments",
        },
      ],
      [
        "../_attachments/off.png",
        {
          ref: "",
          noteDir: ["Notes"],
          index: undefined,
          indexUnavailable: true,
          attachmentsFolder: "_attachments",
        },
      ],
      [
        "../_attachments/shot.png",
        {
          ref: "",
          noteDir: ["Notes"],
          index: {
            rootId: s3RootId,
            folders: [
              { id: s3AttFolderId, name: "_attachments", parentId: s3RootId, modifiedTime: T },
              { id: "VmF1bHQvTm90ZXM", name: "Notes", parentId: s3RootId, modifiedTime: T },
            ],
            files: [],
            images: [{ id: s3ShotId, name: "shot.png", parentId: s3AttFolderId, modifiedTime: T }],
            truncated: false,
          },
          attachmentsFolder: "_attachments",
        },
      ],
    ]);
    const attachments = {
      resolve: (ref: string) => resolveAttachmentRef({ ...indexes.get(ref)!, ref }),
      referenceFor: () => "../_attachments/shot.png",
      recordUpload: vi.fn(),
    };
    const doc = [
      "Intro",
      "![Cut](../_attachments/cut.png)",
      "![Offline](../_attachments/off.png)",
      "![x](../_attachments/shot.png)",
    ].join("\n");
    const result = render(
      <Editor initialText={doc} onChange={vi.fn()} attachments={attachments} />,
    );
    const root = result.getByTestId("editor-host").shadowRoot!;
    const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('[role="textbox"]')!)!;
    parseAll(view);

    expect(
      Array.from(root.querySelectorAll(".cm-image-preview-missing"), (el) => el.textContent),
    ).toEqual(["Image index truncated: Cut", "Image index unavailable: Offline"]);
    expect(previews(root)).toEqual([[`/api/files/${s3ShotId}/thumb?size=800`, "x"]]);
  });

  it("names a preview that fails to load", () => {
    const { view, root } = mountEditor("Intro\n![Beach](/api/files/img-1/blob)\n");
    parseAll(view);
    const img = root.querySelector(".cm-image-preview img");
    expect(img).not.toBeNull();
    act(() => {
      img!.dispatchEvent(new Event("error"));
    });
    expect(root.querySelector(".cm-image-preview-missing")?.textContent).toBe(
      "Beach (unavailable)",
    );
  });

  it("defers slow initial parsing past CodeMirror's 20ms slice and renders previews when background parsing finishes", () => {
    // Varied Markdown inside CodeMirror's initial jsdom viewport (~900 chars) with an attachment
    // image at the end so multiple Lezer parser steps are needed to reach it.
    const filler = Array.from(
      { length: 10 },
      (_, i) => `- item ${i} with **bold**, *em*, \`code\` and [link](https://example.com/${i})`,
    ).join("\n");
    const doc = `${filler}\n\n![Tail](/api/files/img-tail/blob)\n`;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let fakeNow = 1_000_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
        fakeNow += 25;
        return fakeNow;
      });
      const start = fakeNow;
      let mounted: ReturnType<typeof mountEditor>;
      try {
        mounted = mountEditor(doc);
      } finally {
        nowSpy.mockRestore();
      }
      const elapsedDuringMount = fakeNow - start;

      // CodeMirror's own LanguageState.init uses a 20ms slice; neither Editor mount nor
      // imagePreviews should force extra synchronous parsing beyond that slice.
      expect(elapsedDuringMount).toBeLessThan(150);
      expect(syntaxTreeAvailable(mounted.view.state, doc.length)).toBe(false);
      expect(previews(mounted.root)).toEqual([]);

      // Drive CodeMirror's background ParseWorker deterministically until the tree covers the doc.
      for (
        let step = 0;
        step < 20 && !syntaxTreeAvailable(mounted.view.state, doc.length);
        step += 1
      ) {
        act(() => {
          vi.advanceTimersByTime(500);
        });
      }

      // Once background parsing completes, imagePreviews updates its decorations automatically.
      expect(syntaxTreeAvailable(mounted.view.state, doc.length)).toBe(true);
      expect(previews(mounted.root)).toEqual([["/api/files/img-tail/thumb?size=800", "Tail"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the full blob URL lazily without inline styles when thumbnails capability is false", () => {
    const result = render(
      <CapabilitiesContext.Provider value={{ ...DEFAULT_CAPABILITIES, thumbnails: false }}>
        <Editor initialText="See ![Beach](/api/files/img-1/blob)\n" onChange={vi.fn()} />
      </CapabilitiesContext.Provider>,
    );
    const root = result.getByTestId("editor-host").shadowRoot!;
    const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('[role="textbox"]')!)!;
    parseAll(view);
    expect(previews(root)).toEqual([["/api/files/img-1/blob", "Beach"]]);
    const img = root.querySelector<HTMLImageElement>(".cm-image-preview img")!;
    expect(img.loading).toBe("lazy");
    expect(img.getAttribute("style")).toBeNull();
  });

  it("reconfigures preview URLs when thumbnails capability resolves to false after mount", () => {
    const onChange = vi.fn();
    const result = render(
      <CapabilitiesContext.Provider value={DEFAULT_CAPABILITIES}>
        <Editor initialText="See ![Beach](/api/files/img-1/blob)\n" onChange={onChange} />
      </CapabilitiesContext.Provider>,
    );
    const root = result.getByTestId("editor-host").shadowRoot!;
    const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('[role="textbox"]')!)!;
    parseAll(view);
    expect(previews(root)).toEqual([["/api/files/img-1/thumb?size=800", "Beach"]]);

    result.rerender(
      <CapabilitiesContext.Provider value={{ ...DEFAULT_CAPABILITIES, thumbnails: false }}>
        <Editor initialText="See ![Beach](/api/files/img-1/blob)\n" onChange={onChange} />
      </CapabilitiesContext.Provider>,
    );
    expect(previews(root)).toEqual([["/api/files/img-1/blob", "Beach"]]);
  });

  it("resolves relative, spaced, percent, and titled refs identically to Preview", () => {
    const T = "2026-11-20T10:00:00.000Z";
    const index = {
      rootId: "root",
      folders: [
        { id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T },
        { id: "f-notes", name: "Notes", parentId: "root", modifiedTime: T },
      ],
      files: [],
      images: [
        { id: "img-x", name: "x.png", parentId: "f-att", modifiedTime: T },
        { id: "img-spaced", name: "my shot.png", parentId: "f-att", modifiedTime: T },
        { id: "img-pct", name: "100%.png", parentId: "f-att", modifiedTime: T },
      ],
      truncated: false,
    };
    const attachments = {
      resolve: (ref: string) =>
        resolveAttachmentRef({
          ref,
          noteDir: ["Notes"],
          index,
          attachmentsFolder: "_attachments",
        }),
      referenceFor: () => "../_attachments/x.png",
      recordUpload: vi.fn(),
    };
    const doc = [
      "Intro",
      '![Rel](../_attachments/x.png "Hero")',
      "![Spaced](<../_attachments/my shot.png>)",
      "![Pct](../_attachments/100%.png)",
    ].join("\n");

    const result = render(
      <Editor initialText={doc} onChange={vi.fn()} attachments={attachments} />,
    );
    const root = result.getByTestId("editor-host").shadowRoot!;
    const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('[role="textbox"]')!)!;
    parseAll(view);

    expect(previews(root)).toEqual([
      ["/api/files/img-x/thumb?size=800", "Rel"],
      ["/api/files/img-spaced/thumb?size=800", "Spaced"],
      ["/api/files/img-pct/thumb?size=800", "Pct"],
    ]);
  });

  it("resolves non-ASCII refs and renders broken reasons with unfolded URLs", () => {
    const T = "2026-11-20T10:00:00.000Z";
    const index = {
      rootId: "root",
      folders: [
        { id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T },
        { id: "f-notes", name: "Notes", parentId: "root", modifiedTime: T },
      ],
      files: [],
      images: [{ id: "img-cafe", name: "café.png", parentId: "f-att", modifiedTime: T }],
      truncated: false,
    };
    const attachments = {
      resolve: (ref: string) =>
        resolveAttachmentRef({
          ref,
          noteDir: ["Notes"],
          index,
          attachmentsFolder: "_attachments",
        }),
      referenceFor: () => "../_attachments/café.png",
      recordUpload: vi.fn(),
    };
    const doc = [
      "Intro",
      "![Cafe](../_attachments/café.png)",
      "![Missing](../_attachments/nope.png)",
      "![Escaped](../../secret.png)",
    ].join("\n");

    const result = render(
      <Editor initialText={doc} onChange={vi.fn()} attachments={attachments} />,
    );
    const root = result.getByTestId("editor-host").shadowRoot!;
    const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('[role="textbox"]')!)!;
    parseAll(view);

    expect(previews(root)).toEqual([["/api/files/img-cafe/thumb?size=800", "Cafe"]]);
    const broken = Array.from(root.querySelectorAll(".cm-image-preview-missing")).map(
      (el) => el.textContent,
    );
    expect(broken).toEqual(["Image not found: Missing", "Image outside vault: Escaped"]);
    // Broken refs stay unfolded so the user can fix the path directly.
    const lines = Array.from(root.querySelectorAll(".cm-line")).map((el) => el.textContent);
    expect(lines[2]).toBe("![Missing](../_attachments/nope.png)");
    expect(lines[3]).toBe("![Escaped](../../secret.png)");
  });

  it("reconfigures relative image previews when the index arrives after mount", () => {
    const T = "2026-11-20T10:00:00.000Z";
    const pendingAttachments = {
      resolve: (ref: string) =>
        resolveAttachmentRef({
          ref,
          noteDir: ["Notes"],
          index: undefined,
          attachmentsFolder: "_attachments",
        }),
      referenceFor: () => "../_attachments/x.png",
      recordUpload: vi.fn(),
    };
    const onChange = vi.fn();
    const result = render(
      <Editor
        initialText={"Intro\n![Spaced](<../_attachments/my shot.png>)\n"}
        onChange={onChange}
        attachments={pendingAttachments}
      />,
    );
    const root = result.getByTestId("editor-host").shadowRoot!;
    const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('[role="textbox"]')!)!;
    parseAll(view);
    expect(previews(root)).toEqual([]);
    expect(root.querySelector(".cm-image-preview-missing")).toBeNull();

    const loadedAttachments = {
      resolve: (ref: string) =>
        resolveAttachmentRef({
          ref,
          noteDir: ["Notes"],
          index: {
            rootId: "root",
            folders: [{ id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T }],
            files: [],
            images: [{ id: "img-spaced", name: "my shot.png", parentId: "f-att", modifiedTime: T }],
            truncated: false,
          },
          attachmentsFolder: "_attachments",
        }),
      referenceFor: () => "../_attachments/x.png",
      recordUpload: vi.fn(),
    };
    result.rerender(
      <Editor
        initialText={"Intro\n![Spaced](<../_attachments/my shot.png>)\n"}
        onChange={onChange}
        attachments={loadedAttachments}
      />,
    );
    expect(previews(root)).toEqual([["/api/files/img-spaced/thumb?size=800", "Spaced"]]);
  });

  it("renders Obsidian image embeds with width and updates width on edit", () => {
    const T = "2026-11-20T10:00:00.000Z";
    const index = {
      rootId: "root",
      folders: [
        { id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T },
        { id: "f-notes", name: "Notes", parentId: "root", modifiedTime: T },
      ],
      files: [],
      images: [{ id: "img-pixel", name: "pixel.png", parentId: "f-att", modifiedTime: T }],
      truncated: false,
    };
    const attachments = {
      resolve: (ref: string) =>
        resolveAttachmentRef({
          ref,
          noteDir: ["Notes"],
          index,
          attachmentsFolder: "_attachments",
        }),
      referenceFor: () => "../_attachments/pixel.png",
      recordUpload: vi.fn(),
    };
    const doc = ["![[pixel.png]]", "![[pixel.png|300]]", "![[pixel.png|Hero shot]]"].join("\n");

    const result = render(
      <Editor initialText={doc} onChange={vi.fn()} attachments={attachments} />,
    );
    const root = result.getByTestId("editor-host").shadowRoot!;
    const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('[role="textbox"]')!)!;
    parseAll(view);

    const imgs = Array.from(root.querySelectorAll<HTMLImageElement>(".cm-image-preview img"));
    expect(
      imgs.map((img) => ({
        src: img.getAttribute("src"),
        alt: img.alt,
        width: img.getAttribute("width"),
        style: img.getAttribute("style"),
      })),
    ).toEqual([
      { src: "/api/files/img-pixel/thumb?size=800", alt: "pixel.png", width: null, style: null },
      { src: "/api/files/img-pixel/thumb?size=800", alt: "pixel.png", width: "300", style: null },
      { src: "/api/files/img-pixel/thumb?size=800", alt: "Hero shot", width: null, style: null },
    ]);

    // Editing the width (including WxH) updates the widget's width attribute without inline style.
    const pos300 = doc.indexOf("|300");
    act(() => view.dispatch({ changes: { from: pos300 + 1, to: pos300 + 4, insert: "240x120" } }));
    const updatedImgs = Array.from(
      root.querySelectorAll<HTMLImageElement>(".cm-image-preview img"),
    );
    expect(updatedImgs[1].getAttribute("width")).toBe("240");
    expect(updatedImgs[1].getAttribute("style")).toBeNull();
  });

  it("shows broken embed reasons and ignores code, frontmatter, and non-image embeds", () => {
    const T = "2026-11-20T10:00:00.000Z";
    const index = {
      rootId: "root",
      folders: [
        { id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T },
        { id: "f-notes", name: "Notes", parentId: "root", modifiedTime: T },
        { id: "f-alpha", name: "Alpha", parentId: "root", modifiedTime: T },
        { id: "f-beta", name: "Beta", parentId: "root", modifiedTime: T },
      ],
      files: [],
      images: [
        { id: "img-pixel", name: "pixel.png", parentId: "f-att", modifiedTime: T },
        { id: "img-ambig-a", name: "shared.png", parentId: "f-alpha", modifiedTime: T },
        { id: "img-ambig-b", name: "shared.png", parentId: "f-beta", modifiedTime: T },
      ],
      truncated: false,
    };
    const attachments = {
      resolve: (ref: string) =>
        resolveAttachmentRef({
          ref,
          noteDir: ["Notes"],
          index,
          attachmentsFolder: "_attachments",
        }),
      referenceFor: () => "../_attachments/pixel.png",
      recordUpload: vi.fn(),
    };
    const doc = [
      "---",
      "cover: ![[pixel.png]]",
      "---",
      "![[missing.png]]",
      "![[shared.png]]",
      "![[Note]]",
      "`![[pixel.png]]`",
      "```",
      "![[pixel.png]]",
      "```",
    ].join("\n");

    const result = render(
      <Editor initialText={doc} onChange={vi.fn()} attachments={attachments} />,
    );
    const root = result.getByTestId("editor-host").shadowRoot!;
    const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('[role="textbox"]')!)!;
    parseAll(view);

    expect(previews(root)).toEqual([]);
    const broken = Array.from(root.querySelectorAll(".cm-image-preview-missing")).map(
      (el) => el.textContent,
    );
    expect(broken).toEqual(["Image not found: missing.png", "Image not found: shared.png"]);
  });

  it("keeps image URLs folded at the cursor in read-only and toggles immediately on readOnly prop change", () => {
    const text = "Intro\n![Beach](/api/files/img-1/blob)\nAfter";
    const onChange = vi.fn();
    const result = render(<Editor initialText={text} onChange={onChange} readOnly={false} />);
    const root = result.getByTestId("editor-host").shadowRoot!;
    const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('[role="textbox"]')!)!;
    parseAll(view);

    act(() => view.dispatch({ selection: EditorSelection.cursor(text.indexOf("Beach")) }));
    expect(root.querySelectorAll(".cm-line")[1].textContent).toBe(
      "![Beach](/api/files/img-1/blob)",
    );

    // Locking via prop (Compartment reconfigure) folds the URL immediately without moving selection.
    result.rerender(<Editor initialText={text} onChange={onChange} readOnly={true} />);
    expect(root.querySelectorAll(".cm-line")[1].textContent).toBe("![Beach]");
    expect(root.querySelectorAll(".cm-line")[1].querySelector(".cm-image-link")).not.toBeNull();

    // Unlocking unfolds the URL immediately without moving selection.
    result.rerender(<Editor initialText={text} onChange={onChange} readOnly={false} />);
    expect(root.querySelectorAll(".cm-line")[1].textContent).toBe(
      "![Beach](/api/files/img-1/blob)",
    );
  });
});
