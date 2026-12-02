# Templates & Declarative Query Blocks

Markyard supports reusable Markdown templates with dynamic placeholders and live declarative ```` ```query ```` blocks that filter, sort, and summarize notes and tasks directly in Preview mode and inline inside Edit mode—all client-side, with zero custom scripting and full strict-CSP safety.

## Templates

Create plain `.md` files inside your vault's templates folder (`Templates` by default, configurable in **Settings → Vault → Templates folder**). Templates are ordinary Google Drive Markdown files, so they sync across devices and remain portable.

Both **Templates folder** and **Daily notes folder** accept a vault-relative path with `/` between folder names (for example `Meta/Templates` or `Journal/Daily`), as well as a single root-level folder name. Leading and trailing slashes and whitespace around segments are trimmed automatically; empty middle segments, `.`/`..`, and folder names longer than 255 UTF-8 bytes are rejected. Matching is case-insensitive at every level, with exact case preferred when multiple folders differ only by case. Folder names that themselves contain `/` cannot be addressed by a configured path.

### Using templates

- **Slash menu (`/`)**: Type `/` at the start of a line or after whitespace in the editor to insert built-in blocks (`/today`, `/time`, `/task`, `/callout`, `/table`, `/code`, `/divider`) or any note from your configured templates folder.
- **Command palette (`Cmd+K`)**: Run **New note from template…** to pick a template, enter a title, and choose any destination folder (defaulting to the current folder or vault root) with all placeholders expanded automatically.
- **Daily notes (`Daily.md`)**: When a note named `Daily.md` exists in your configured templates folder, opening today's daily note uses it as the initial body for a newly created daily note (placing the editor caret at `{{cursor}}` when present). If the configured **Daily notes folder** (or any parent folder along its path, such as `Journal` in `Journal/Daily`) does not exist yet, Markyard creates the missing folders automatically—including offline through the operations queue—and expands `{{folder}}` to the daily folder's own name (or `""` at the vault root).

### Template tokens

All placeholders are case-sensitive inside `{{ ... }}` (surrounding whitespace inside the braces is optional, e.g. `{{ date }}`). Dates and times use your device's local timezone.

| Token | Output / behavior |
| --- | --- |
| `{{date}}` | Today's date in ISO format (`YYYY-MM-DD`, e.g. `2026-11-27`) |
| `{{time}}` | Current local time (`HH:mm`, 24-hour, e.g. `14:05`) |
| `{{datetime}}` | Local date and time (`YYYY-MM-DD HH:mm`) |
| `{{weekday}}` | Full weekday name (e.g. `Friday`) |
| `{{week}}` | ISO 8601 week number (`YYYY-Www`, e.g. `2026-W48`) |
| `{{month}}` | ISO month (`YYYY-MM`, e.g. `2026-11`; use `{{date:MMMM}}` for the full month name) |
| `{{date+Nd}}`, `{{date-Nd}}` | Date offset by `N` days (`d`), weeks (`w`), months (`m`), or years (`y`) — e.g. `{{date+1d}}`, `{{date-1w}}`, `{{date+1m}}`, `{{date-1y}}` |
| `{{date:FORMAT}}` | Custom formatted date (also combinable with offsets: `{{date+7d:MMM D, YYYY}}`) |
| `{{title}}` | Current note's filename without `.md` |
| `{{folder}}` | Current note's folder path (empty string at vault root) |
| `{{fm.<key>}}` or `{{frontmatter.<key>}}` | Value of a YAML frontmatter property on the current note (lists join with `, `; missing keys expand to empty string) |
| `{{cursor}}` | Removed on expansion; places the editor caret at its first occurrence |

#### Date format tokens (`{{date:FORMAT}}`)

| Format token | Example | Meaning |
| --- | --- | --- |
| `YYYY` | `2026` | 4-digit year |
| `YY` | `26` | 2-digit year |
| `MMMM` | `November` | Full month name |
| `MMM` | `Nov` | Abbreviated month name |
| `MM` | `11` | 2-digit month (`01`–`12`) |
| `M` | `11` | Unpadded month (`1`–`12`) |
| `DD` | `27` | 2-digit day of month (`01`–`31`) |
| `D` | `27` | Unpadded day of month (`1`–`31`) |
| `dddd` | `Friday` | Full weekday name |
| `ddd` | `Fri` | Abbreviated weekday name |
| `HH` | `09` | 2-digit hour (`00`–`23`) |
| `mm` | `05` | 2-digit minute (`00`–`59`) |
| `WW` | `48` | 2-digit ISO week number (`01`–`53`) |

#### Example `Templates/Daily.md`

```markdown
---
date: {{date}}
week: {{week}}
tags: [daily]
---

# {{date:dddd, MMMM D, YYYY}}

## Focus
- [ ] {{cursor}}

## Due this week
```

---

## Declarative Query Blocks

Add a fenced ```` ```query ```` code block to any Markdown note to render live lists, tables, boards, interactive task lists, or counts in Preview mode and inline inside Edit mode. Queries are purely declarative (no JavaScript evaluation) and run locally over your cached vault notes.

### Edit mode (Live Preview)

- **Cursor outside the block**: A closed top-level ```` ```query ```` block folds into its rendered result directly inside the editor, with an **Edit** button in the header to unfold it.
- **Keyboard unfolding**: Moving across a folded block with `ArrowDown` / `ArrowUp` (or `Ctrl-n` / `Ctrl-p` on macOS) stops on its edge and unfolds it. Pressing `Backspace` at the start of the line after a folded block or `Delete` at the end of the line before it moves the cursor into the block instead of joining lines onto the fence.
- **Cursor inside the block**: The YAML remains editable with syntax highlighting, and a **Live preview** renders right below the closing fence—updating as you type.
- **Unclosed fences**: While typing a new ```` ```query ```` block before adding the closing fence, it stays plain text.
- Note links and task checkboxes remain interactive inline (respecting Read-only mode and preserving unsaved edits in the current note).

### Block schema

Each line is a `key: value` pair (keys are case-insensitive; blank lines and `#` comment lines are ignored):

| Key | Optional | Default | Description |
| --- | --- | --- | --- |
| `type` | Yes | `notes` | What to query: `notes` or `tasks` |
| `from` | Yes | All folders | Folder prefix (e.g. `Projects` or `Projects/Mobile`). Use `""` or `/` for root-level notes only. |
| `where` | Yes | All items | Boolean filter expression (see below) |
| `sort` | Yes | `modified desc` (`notes`) or `due asc` (`tasks`) | `<field> [asc\|desc]`; missing values always sort last |
| `limit` | Yes | Unlimited | Positive integer capping the number of displayed results |
| `view` | Yes | `list` (`notes`) or `tasks` (`tasks`) | Output format: `list`, `table(col1 [as label], col2, ...)`, `board(field [: v1, v2, ...] [; f1 [as label], f2, ...])`, `tasks`, or `count` |

### `where` filter syntax

Expressions support operator precedence **`OR` < `AND` < `NOT` < `(...)`** (keywords are case-insensitive).

- **Tag check**: `#tag` matches case-insensitively against frontmatter tags and inline `#tags` in the note body (outside code fences and inline code). For `type: tasks`, `#tag` matches both task-level `#tags` and parent note tags.
- **Comparisons**: `<field> <op> <value>` with operators `=`, `!=`, `<`, `<=`, `>`, `>=`, and `contains` (case-insensitive substring match on strings, or case-insensitive element/substring match on lists like `tags`).
- **Bare truthy check**: `<field>` (or `NOT <field>`) checks whether a field is present and truthy (e.g. `where: NOT done`, `where: published`, `where: due`). Empty values, `null` and `~` are not truthy, and neither is a list holding only those.
- **Literals**:
  - Strings: `"double quoted"`, `'single quoted'`, or unquoted words (`active`, `2026-11-27`)
  - Numbers: `1`, `2.5`, `-10` (ordering compares numerically when both sides are numbers)
  - Booleans: `true`, `false`
  - Relative dates: `today`, `today+Nd`, `today-Nd`, `today+Nw`, `today-Nw`, `today+Nm`, `today-Nm` (`d` = days, `w` = weeks, `m` = months)

### Available fields

#### Built-in fields for `type: notes`

- `title` — note filename without `.md`
- `name` — full filename (e.g. `Alpha.md`)
- `folder` — folder path (`""` at vault root)
- `path` — full path without `.md` (e.g. `Projects/Alpha`)
- `modified` — last modified timestamp (normalized to `YYYY-MM-DD` when compared with dates or relative dates)
- `tags` — combined frontmatter and inline body tags
- **Any YAML frontmatter property** — looked up case-insensitively (e.g. `status`, `priority`, `owner`)

#### Built-in fields for `type: tasks`

- `text` — task body text
- `done` — boolean (`true` for `[x]`, `false` for `[ ]`)
- `due` — `@YYYY-MM-DD` due date on the task (empty when unset)
- `line` — 1-based line number in the source note
- `tags` — task-level `#tags`
- **Parent note fields** — `title`, `name`, `folder`, `path`, `modified`, and any parent note YAML frontmatter property not shadowed by a task field

### Views

- **`list`**: Compact list of clickable note links with folder subtitles (or task items when `type: tasks`).
- **`table(col1, col2, ...)`**: Responsive table with the requested columns. A `title` column renders as clickable note links, `tags` renders as pills, `modified` formats as `YYYY-MM-DD`, and missing values display as `—`. Any column can be given a custom display header with case-insensitive `as` using an unquoted word or a single/double-quoted label (commas, spaces, and parentheses are allowed inside quotes; quotes escape like `where` strings: `\"` or `''`, and a literal backslash is `\\`)—for example, `view: table(title as "Project", status as Status, modified as "Updated")`. Special cell formatting continues to follow the underlying field name.
- **`tasks`** (requires `type: tasks`): Interactive checklist with optional `@YYYY-MM-DD` due badges and source note links. Checking or unchecking a task updates the view immediately and saves the change back to the source note through the sync queue (and records an undoable edit when toggling a task inside the active note in Edit mode). If the note changed since the results were drawn, the click writes nothing and the results refresh.
- **`board(field)`** or **`board(field: v1, v2, "v 3")`** (`type: notes` only): A board of the matching notes, one column per value of a frontmatter `field` (for example `status`). Each card shows the note title as a link that opens it, with its folder underneath. Columns:
  - Declared values come first, in the order given, and show even when no note has them. Values that notes have but the list does not declare follow them, sorted alphabetically. Without a declaration, the columns are the values present, sorted alphabetically.
  - Values group case-insensitively, like `where: field = value`. A column shows the declared spelling, otherwise the first spelling met in query order.
  - **No *field*** comes first, for notes where the field is missing, empty, `null` or `~`; **Multiple values** comes last, for notes listing two or more values. Each shows only when it holds a card. A one-item list (`status: [todo]`) counts as its value. To hide notes without the field, filter with `where: <field>`.
  - Cards follow the query `sort` inside each column (default `modified desc`); `limit` caps the total before the notes are grouped.
  - Quote a value that contains spaces, commas or semicolons, like `table(... as "...")` labels. The field must be a frontmatter property: `title`, `name`, `folder`, `path`, `modified` and `tags` are built-in fields and are rejected.
  - **Card fields**: after a `;`, list extra fields for each card to show under its title and folder, for example `board(status: todo, doing; priority, owner as Owner)` or `board(status; priority, tags)`. Each field follows the `table(...)` column rules: any built-in or frontmatter field, an optional `as` label (unquoted or quoted), `tags` as pills, `modified` as `YYYY-MM-DD`, lists joined with `, `. A card lists the fields in the order given, one per row with its label; a field that is missing, empty, `null` or `~` on that note (or a list of only those) is left out of its card rather than shown as `—`. `title` and the board's own field are rejected, since the card title and its column already show them. Only one `;` may appear outside quotes.
  - Assistive tech names the board "Query board", or "Query board N" when it is the Nth query block of the note, so several boards in one note stay distinct.
  - Moving a card sets the note's *field* to the target column's value. Open a card's actions menu and pick a column, or (in Preview) drag the card onto a column; in Edit mode the menu is the only way, so dragging never fights the editor's own selection. Only the field's value is rewritten (a list such as `status: [todo]` stays a list), every other byte of the note is kept, and the board shows the move at once. A note without the field gets it added when its card leaves **No *field***.
  - **No *field*** is a source only: no card moves into it. **Multiple values** is neither source nor target. A card stays in place when its field is YAML the properties panel cannot edit either (block scalars, anchors, tags like `!!str`, nested values) or when two keys differ only by case. Cards keep the query `sort` order; there is no reordering inside a column. With the default `modified desc` sort, a moved card first shows in its new column at the place its old modified time gives it, then lands at the top once the board reloads the saved note with its new modified time.
  - Moves save like task toggles: the open note as an undoable edit in Edit mode, other notes through the sync queue (also offline). If the note's field changed since the board was drawn, the move writes nothing, the board refreshes and says so.
- **`count`**: Clean numeric summary card showing how many notes or tasks match the query.

### Examples

#### Active projects table

````markdown
```query
from: Projects
where: status = "active" AND NOT #archived
sort: priority asc
view: table(title, status, priority, tags, modified)
```
````

#### Projects by status

````markdown
```query
from: Projects
sort: priority asc
view: board(status: todo, "in progress", done; priority, owner as Owner)
```
````

#### Open tasks due in the next 7 days

````markdown
```query
type: tasks
where: NOT done AND due <= today+7d
sort: due asc
view: tasks
```
````

#### Count of open urgent tasks

````markdown
```query
type: tasks
where: NOT done AND #urgent
view: count
```
````

### Local cache & offline vault behavior

Query blocks evaluate strictly against notes cached locally on your device (in memory, pending edits, or IndexedDB) so both Preview and Edit mode stay instant and never trigger background Google Drive downloads.

Each query block displays a compact footer showing both the number of results and how many vault notes are currently cached (for example, `3 results · 14 of 120 notes cached`). To include every note in your vault in query results—even notes you have not opened recently—enable **Offline vault** pinning in **Settings**.
