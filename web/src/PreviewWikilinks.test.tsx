import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { Preview } from "./components/Preview";
import { type PkmApi, PkmContext } from "./pkm";

function renderPreview(text: string) {
  const pkm: PkmApi = {
    notes: [
      { id: "alpha", name: "Alpha.md", path: [], folderId: "root" },
      { id: "plan-work", name: "Plan.md", path: ["Work"], folderId: "work" },
      { id: "plan-home", name: "Plan.md", path: ["Home"], folderId: "home" },
      { id: "spaced", name: "My Note.md", path: ["Projects"], folderId: "projects" },
      { id: "solo", name: "Solo.md", path: ["Projects", "Deep"], folderId: "deep" },
      { id: "cur", name: "Current.md", path: ["Home"], folderId: "home" },
    ],
    currentFileId: "cur",
    vaultPinned: false,
    openNote: vi.fn(),
    createNote: vi.fn(),
    loadTemplates: vi.fn(async () => []),
  };
  render(
    <PkmContext.Provider value={pkm}>
      <Preview text={text} />
    </PkmContext.Provider>,
  );
  return pkm;
}

describe("Preview wikilinks", () => {
  it("renders resolved links that open the note at the heading", () => {
    const pkm = renderPreview("See [[alpha#Goals|the plan]] and [[Plan]] and [[Work/Plan]].");
    const alias = screen.getByRole("link", { name: "the plan" });
    expect(alias).toHaveClass("wikilink");
    fireEvent.click(alias);
    expect(pkm.openNote).toHaveBeenCalledWith("alpha", { heading: "Goals" });

    // Same folder wins for an ambiguous stem; a folder path picks the other one.
    fireEvent.click(screen.getByRole("link", { name: "Plan" }));
    expect(pkm.openNote).toHaveBeenLastCalledWith("plan-home", { heading: undefined });
    fireEvent.click(screen.getByRole("link", { name: "Work/Plan" }));
    expect(pkm.openNote).toHaveBeenLastCalledWith("plan-work", { heading: undefined });
  });

  it("renders unresolved links as create buttons", () => {
    const pkm = renderPreview("- todo [[Ideas/New idea]]");
    const button = screen.getByRole("button", { name: "Ideas/New idea" });
    expect(button).toHaveClass("wikilink-unresolved");
    fireEvent.click(button);
    expect(pkm.createNote).toHaveBeenCalledWith("New idea");
  });

  it("keeps links in code literal and same-note heading links working", () => {
    const pkm = renderPreview("`[[Alpha]]`\n\n```\n[[Alpha]]\n```\n\nJump to [[#Risks]]");
    expect(screen.getAllByText("[[Alpha]]")).toHaveLength(2);
    fireEvent.click(screen.getByRole("link", { name: "Risks" }));
    expect(pkm.openNote).toHaveBeenCalledWith("cur", { heading: "Risks" });
  });

  it("keeps non-image ![[Note]] embeds as wikilinks", () => {
    const pkm = renderPreview("See ![[Alpha]] and ![[Alpha#Goals|the plan]].");
    expect(screen.queryByRole("img")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Alpha" }));
    expect(pkm.openNote).toHaveBeenCalledWith("alpha", { heading: undefined });
    fireEvent.click(screen.getByRole("link", { name: "the plan" }));
    expect(pkm.openNote).toHaveBeenLastCalledWith("alpha", { heading: "Goals" });
  });
});

describe("Preview relative note links", () => {
  it("resolves relative, angle-bracketed, percent-encoded, rooted and unique note links and navigates on plain click", () => {
    const pkm = renderPreview(
      [
        "[work plan](../Work/Plan.md#Key%20Risks)",
        "[spaced](<../Projects/My Note.md>)",
        "[encoded](../Projects/My%20Note.md)",
        "[rooted](/Alpha.md)",
        "[unique](Solo.md)",
      ].join(" "),
    );

    const workLink = screen.getByRole("link", { name: "work plan" });
    expect(workLink).toHaveClass("wikilink");
    expect(workLink).toHaveAttribute("data-note-id", "plan-work");
    expect(workLink).toHaveAttribute("href", "/?file=plan-work");
    fireEvent.click(workLink);
    expect(pkm.openNote).toHaveBeenCalledWith("plan-work", { heading: "Key Risks" });

    // Modifier clicks keep the browser's default anchor behavior.
    const metaEvent = new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true });
    workLink.dispatchEvent(metaEvent);
    expect(metaEvent.defaultPrevented).toBe(false);
    expect(pkm.openNote).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("link", { name: "spaced" }));
    expect(pkm.openNote).toHaveBeenLastCalledWith("spaced", { heading: undefined });

    fireEvent.click(screen.getByRole("link", { name: "encoded" }));
    expect(pkm.openNote).toHaveBeenLastCalledWith("spaced", { heading: undefined });

    fireEvent.click(screen.getByRole("link", { name: "rooted" }));
    expect(pkm.openNote).toHaveBeenLastCalledWith("alpha", { heading: undefined });

    fireEvent.click(screen.getByRole("link", { name: "unique" }));
    expect(pkm.openNote).toHaveBeenLastCalledWith("solo", { heading: undefined });
  });

  it("renders unresolved and out-of-vault .md links as spans with a title", () => {
    const pkm = renderPreview("See [missing](../Missing.md) and [escaped](../../Alpha.md).");
    expect(screen.queryByRole("link")).toBeNull();

    const missing = screen.getByText("missing");
    expect(missing.tagName).toBe("SPAN");
    expect(missing).toHaveClass("wikilink", "wikilink-unresolved");
    expect(missing).toHaveAttribute("title", "Note not found: ../Missing.md");
    fireEvent.click(missing);
    expect(pkm.openNote).not.toHaveBeenCalled();

    const escaped = screen.getByText("escaped");
    expect(escaped.tagName).toBe("SPAN");
    expect(escaped).toHaveClass("wikilink", "wikilink-unresolved");
    expect(escaped).toHaveAttribute("title", "Note not found: ../../Alpha.md");
  });

  it("keeps external, anchor, mailto, non-.md, and contextless links unchanged", () => {
    const pkm = renderPreview(
      "[ext](https://example.com/Plan.md) [anchor](#Risks) [mail](mailto:a@b.com) [pdf](../doc.pdf)",
    );

    const ext = screen.getByRole("link", { name: "ext" });
    expect(ext).toHaveAttribute("href", "https://example.com/Plan.md");
    expect(ext).toHaveAttribute("target", "_blank");
    expect(ext).not.toHaveClass("wikilink");

    const anchor = screen.getByRole("link", { name: "anchor" });
    expect(anchor).toHaveAttribute("href", "#Risks");
    expect(anchor).not.toHaveClass("wikilink");

    const mail = screen.getByRole("link", { name: "mail" });
    expect(mail).toHaveAttribute("href", "mailto:a@b.com");
    expect(mail).not.toHaveClass("wikilink");

    const pdf = screen.getByRole("link", { name: "pdf" });
    expect(pdf).toHaveAttribute("href", "../doc.pdf");
    expect(pdf).not.toHaveClass("wikilink");
    expect(pkm.openNote).not.toHaveBeenCalled();

    // Without PkmContext, relative .md links stay plain <a> elements.
    const { container } = render(<Preview text="[plain](../Work/Plan.md)" />);
    const plain = container.querySelector("a");
    expect(plain).not.toBeNull();
    expect(plain).toHaveAttribute("href", "../Work/Plan.md");
    expect(plain).not.toHaveClass("wikilink");
  });
});
