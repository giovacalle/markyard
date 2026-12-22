import { fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { type PkmApi, PkmContext } from "./pkm";
import { renderNote } from "./test-note";

/** Mounts the note with a vault; a blank first line keeps the initial cursor off every link. */
async function renderLinks(text: string) {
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
  const { note } = await renderNote(`\n${text}`, {
    wrapper: ({ children }) => <PkmContext.Provider value={pkm}>{children}</PkmContext.Provider>,
  });
  return { pkm, screen: note };
}

describe("Wikilinks in the note", () => {
  it("renders resolved links that open the note at the heading", async () => {
    const { pkm, screen } = await renderLinks(
      "See [[alpha#Goals|the plan]] and [[Plan]] and [[Work/Plan]].",
    );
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

  it("renders unresolved links as create buttons", async () => {
    const { pkm, screen } = await renderLinks("- todo [[Ideas/New idea]]");
    const button = screen.getByRole("button", { name: "Ideas/New idea" });
    expect(button).toHaveClass("wikilink-unresolved");
    fireEvent.click(button);
    expect(pkm.createNote).toHaveBeenCalledWith("New idea");
  });

  it("keeps links in code literal and same-note heading links working", async () => {
    const { pkm, screen } = await renderLinks(
      "`[[Alpha]]`\n\n```\n[[Alpha]]\n```\n\nJump to [[#Risks]]",
    );
    expect(screen.getAllByText("[[Alpha]]")).toHaveLength(2);
    fireEvent.click(screen.getByRole("link", { name: "Risks" }));
    expect(pkm.openNote).toHaveBeenCalledWith("cur", { heading: "Risks" });
  });
});

describe("Relative note links in the note", () => {
  it("resolves relative, angle-bracketed, percent-encoded, rooted and unique note links and navigates on plain click", async () => {
    const { pkm, screen } = await renderLinks(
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

  it("renders unresolved and out-of-vault .md links as spans with a title", async () => {
    const { pkm, screen } = await renderLinks(
      "See [missing](../Missing.md) and [escaped](../../Alpha.md).",
    );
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

  it("keeps external, anchor, mailto, non-.md, and contextless links unchanged", async () => {
    const { pkm, screen } = await renderLinks(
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
  });

  it("keeps relative .md links plain anchors without a vault", async () => {
    const { shadow } = await renderNote("\n[plain](../Work/Plan.md)");
    const plain = shadow.querySelector("a");
    expect(plain).not.toBeNull();
    expect(plain).toHaveAttribute("href", "../Work/Plan.md");
    expect(plain).not.toHaveClass("wikilink");
  });
});
