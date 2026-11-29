# Kanban Boards

A ```` ```kanban ```` fenced block renders as a board of columns and cards in **Preview** mode. The board is plain Markdown inside the fence, so the note stays readable in Google Drive, Obsidian, or any other editor.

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
- Card text is inline Markdown: emphasis, `code`, links and `[[wikilinks]]`, which open the linked note when clicked. Tags such as `#docs` show as plain text, as elsewhere in Preview.
- A checkbox card (`- [ ] …`) shows its text; a checked one (`- [x] …`) is shown as done. Checkboxes on the board cannot be toggled.
- Blank lines anywhere in the block are ignored. A note can hold any number of boards.

## Errors

The board refuses to guess, so these blocks show their source and an error message instead of a board:

- A block with no `## ` column heading.
- Any non-blank line under a column that is not a top-level `-`, `*` or `+` list item: indented or continuation lines, nested lists, numbered lists (`1.`), paragraphs, or `###` headings. Cards are one line each.

## Moving and adding cards

- **Move a card**: open the card's **…** menu and pick a column under **Move to**. The card's line moves to the end of that column. The menu works with the keyboard: Tab to the **…** button, Enter to open it, the arrow keys to pick a column, Enter to move.
- **Add a card**: press **Add card** under a column, type the text and press Enter; Escape cancels and blank text is ignored. The new card goes after the column's last card, or directly under its heading when it is empty. It copies the bullet of the column's last card (`- `, `* ` or `+ `, plus an unchecked `[ ] ` when that card is a checkbox), otherwise `- `, and the line ending the block already uses.
- Each change rewrites only the lines it touches inside that one block and is saved like any other edit. Frontmatter, the rest of the note, other boards, blank lines and line endings (including CRLF) are left exactly as they were.
- If the block changed since the board was drawn (for example a sync brought in a newer version, or an earlier change has not shown yet), the change is refused, the board says so, and it shows the current text once that arrives; try again from there.
- Renaming or deleting cards and columns, and checking off checkbox cards, are done in the Markdown.

## Where it shows

- **Preview** shows the board, and you can move and add cards there (see below).
- **Edit** mode shows the block as plain source text, with no board.
- A block nested in a list or blockquote, indented, or missing its closing fence still renders as a board in Preview, and that board is always read-only: Markyard only ever rewrites fences it can splice back byte for byte.
- When the note cannot be edited, the board is shown with its menus and **Add card** buttons disabled.
- Anywhere outside Markyard the block is an ordinary fenced code block holding a Markdown outline, so nothing is lost.
