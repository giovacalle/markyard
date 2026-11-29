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

## Where it shows

- **Preview** shows the board. It is read-only: change the board by editing its Markdown.
- **Edit** mode shows the block as plain source text, with no board.
- A block nested in a list or blockquote, indented, or missing its closing fence still renders as a board in Preview, and that board is always read-only: Markyard only ever rewrites fences it can splice back byte for byte.
- Anywhere outside Markyard the block is an ordinary fenced code block holding a Markdown outline, so nothing is lost.
