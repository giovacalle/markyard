# Kanban Boards

A ```` ```kanban ```` fenced block renders live as an interactive board of columns and cards directly inside the editor. The board is plain Markdown inside the fence, so the note stays readable in Google Drive, Obsidian, or any other editor.

To see notes as cards grouped by a frontmatter field (for example `status`) instead, use a query block with `view: board(status)`; see [Templates & Declarative Query Blocks](templates-and-queries.md#views).

## Format

````markdown
```kanban
Text before the first heading is kept in the note but not shown on the board.

## Todo
- Draft the **release notes**
- Review [[Roadmap]] #docs

## Doing
- [ ] Wire up the API

## Done
- [x] Ship the first version
```
````

- A `## ` heading starts a column; its text is the column title. A column with no cards is shown empty.
- Every top-level list item under a column is a one-line card. The `-`, `*` and `+` bullets all work.
- Card text is inline Markdown: emphasis, `code`, links and `[[wikilinks]]`, which open the linked note when clicked. Tags such as `#docs` show as plain text.
- A checkbox card (`- [ ] …`) shows its text; a checked one (`- [x] …`) is shown as done. Checkboxes on the board cannot be toggled.
- Blank lines anywhere in the block are ignored. A note can hold any number of boards.

## Errors

The board refuses to guess, so these blocks show their source and an error message instead of a board:

- A block with no `## ` column heading.
- Any non-blank line under a column that is not a top-level `-`, `*` or `+` list item: indented or continuation lines, nested lists, numbered lists (`1.`), paragraphs, or `###` headings. Cards are one line each.

## Moving and adding cards

- **Move a card**: open the card's **…** menu and pick a column under **Move to**. The card's line moves to the end of that column. The menu works with the keyboard: Tab to the **…** button, Enter to open it, the arrow keys to pick a column, Enter to move. After a move, focus is on the moved card's **…** button in its new place.
- **Drag a card** with the mouse or a pen: press on the card (not its **…** button) and move it. The card follows the pointer, and a line above a card or a highlighted column shows where it will land. Release over a card to put the card before it, or over any other part of a column (its title, empty area or **Add card**) to put it at the end of that column; this works within a column too. Press Escape, or release outside the columns, to cancel without changing the note. Releasing the card where it already is changes nothing. On touch screens dragging scrolls the board as usual, so use the **…** menu there.
- **Add a card**: press **Add card** under a column, type the text and press Enter; Escape cancels and blank text is ignored. The new card goes after the column's last card, or directly under its heading when it is empty. It copies the bullet of the column's last card (`- `, `* ` or `+ `, plus an unchecked `[ ] ` when that card is a checkbox), otherwise `- `, and the line ending the block already uses.
- Each change rewrites only the lines it touches inside that one block and is saved like any other edit. Frontmatter, the rest of the note, other boards, blank lines and line endings (including CRLF) are left exactly as they were.
- If the block changed since the board was drawn (for example a sync brought in a newer version, or an earlier change has not shown yet), the change is refused, the board says so, and it shows the current text once that arrives; try again from there.
- Renaming or deleting cards and columns, and checking off checkbox cards, are done in the Markdown.

## Where it shows

- **Cursor outside the block**: A closed top-level ```` ```kanban ```` block folds into the interactive board directly inside the editor, with an **Edit** button in the header (and `ArrowDown`/`ArrowUp`, `Ctrl-n`/`Ctrl-p` on macOS, or `Backspace`/`Delete` keyboard unfolding) to edit the raw Markdown.
- **Cursor inside the block**: The Markdown stays editable, and a live board renders right below the closing fence—updating as you type.
- Moving, dragging, and adding cards work in the board whenever the note is editable and the fence can be spliced byte for byte.
- A block nested in a list or blockquote or indented renders a read-only live board below the fence, and an unclosed block stays plain text: Markyard only ever rewrites fences it can splice back byte for byte.
- When the note is in Read-only mode, the board is shown with its menus and **Add card** buttons disabled, and cards cannot be dragged.
- Anywhere outside Markyard the block is an ordinary fenced code block holding a Markdown outline, so nothing is lost.
