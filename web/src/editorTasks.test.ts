import { defaultKeymap, history, undo, undoDepth } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { ensureSyntaxTree } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { concealMarkup } from "./concealMarkup";
import { matchCodeLanguage } from "./editorCodeLanguages";
import { editorTasks } from "./editorTasks";

let activeViews: EditorView[] = [];

afterEach(() => {
  for (const view of activeViews) {
    view.destroy();
  }
  activeViews = [];
  document.body.innerHTML = "";
});

function mountView(
  doc: string,
  selection: EditorSelection | number = 0,
  extraExtensions: readonly Extension[] = [],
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
      concealMarkup,
      editorTasks,
      keymap.of(defaultKeymap),
      ...extraExtensions,
    ],
  });
  const view = new EditorView({ state, parent });
  activeViews.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
  view.dispatch({});
  return view;
}

function checkboxes(view: EditorView): HTMLInputElement[] {
  return Array.from(view.contentDOM.querySelectorAll<HTMLInputElement>("input.cm-md-task"));
}

function lineTexts(view: EditorView): string[] {
  return Array.from(view.contentDOM.querySelectorAll(".cm-line")).map(
    (line) => line.textContent ?? "",
  );
}

describe("editorTasks", () => {
  it("clicking the checkbox toggles [ ] to [x] in one undo step", () => {
    const doc = "Intro\n- [ ] Buy milk\n- [x] Walk dog\n- [X] Read book";
    const view = mountView(doc, 0);

    const boxes = checkboxes(view);
    expect(boxes).toHaveLength(3);
    expect(boxes[0].checked).toBe(false);
    expect(boxes[1].checked).toBe(true);
    expect(boxes[2].checked).toBe(true);
    expect(undoDepth(view.state)).toBe(0);

    // Toggle unchecked -> checked.
    fireEvent.click(boxes[0]);
    expect(view.state.doc.toString()).toBe(
      "Intro\n- [x] Buy milk\n- [x] Walk dog\n- [X] Read book",
    );
    expect(checkboxes(view)[0].checked).toBe(true);
    expect(undoDepth(view.state)).toBe(1);

    // Single undo restores the original source.
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
    expect(checkboxes(view)[0].checked).toBe(false);
    expect(undoDepth(view.state)).toBe(0);

    // Toggle checked [x] -> [ ] and uppercase [X] -> [ ].
    fireEvent.click(checkboxes(view)[1]);
    expect(view.state.doc.toString()).toBe(
      "Intro\n- [ ] Buy milk\n- [ ] Walk dog\n- [X] Read book",
    );
    fireEvent.click(checkboxes(view)[2]);
    expect(view.state.doc.toString()).toBe(
      "Intro\n- [ ] Buy milk\n- [ ] Walk dog\n- [ ] Read book",
    );
    expect(undoDepth(view.state)).toBe(2);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(
      "Intro\n- [ ] Buy milk\n- [ ] Walk dog\n- [X] Read book",
    );
  });

  it("conceals the marker while keeping task text editable and reveals source only when selection touches the marker", () => {
    const doc = "- [ ] Ship **feature**\nTail";
    const view = mountView(doc, doc.indexOf("Tail"));

    expect(checkboxes(view)).toHaveLength(1);
    expect(lineTexts(view)[0]).toBe(" Ship feature");

    // Placing the cursor inside the task text keeps the checkbox rendered.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Ship") + 2) });
    expect(checkboxes(view)).toHaveLength(1);
    expect(lineTexts(view)[0]).toBe(" Ship feature");

    // Placing the cursor at the end of the marker reveals `- [ ] `.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("]") + 1) });
    expect(checkboxes(view)).toHaveLength(0);
    expect(lineTexts(view)[0]).toBe("- [ ] Ship feature");

    // Moving back into the task text re-conceals the marker as a checkbox.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Ship")) });
    expect(checkboxes(view)).toHaveLength(1);
  });

  it("supports nested tasks, ordered-list tasks, alternative markers, and blockquoted tasks", () => {
    const doc = [
      "Intro",
      "- [ ] parent",
      "  - [x] child",
      "    * [ ] grandchild",
      "+ [x] plus",
      "1. [ ] ordered dot",
      "2) [x] ordered paren",
      "> - [ ] quoted",
    ].join("\n");
    const view = mountView(doc, 0);

    const boxes = checkboxes(view);
    expect(boxes).toHaveLength(7);
    expect(boxes.map((box) => box.checked)).toEqual([false, true, false, true, false, true, false]);

    // Toggle nested child, ordered dot, and quoted task.
    fireEvent.click(boxes[1]);
    fireEvent.click(checkboxes(view)[4]);
    fireEvent.click(checkboxes(view)[6]);

    expect(view.state.doc.toString()).toBe(
      [
        "Intro",
        "- [ ] parent",
        "  - [ ] child",
        "    * [ ] grandchild",
        "+ [x] plus",
        "1. [x] ordered dot",
        "2) [x] ordered paren",
        "> - [x] quoted",
      ].join("\n"),
    );
  });

  it("toggles the right task after edits above shift its document offset", () => {
    const doc = "Top\n- [ ] Target task";
    const view = mountView(doc, 0);
    const originalBox = checkboxes(view)[0];

    view.dispatch({ changes: { from: 0, insert: "Inserted line\n" } });
    // The widget DOM node is reused when checked and readOnly did not change.
    expect(checkboxes(view)[0]).toBe(originalBox);

    fireEvent.click(originalBox);
    expect(view.state.doc.toString()).toBe("Inserted line\nTop\n- [x] Target task");
  });

  it("handles a list marker separated from the task marker by a newline without crashing", () => {
    const doc = "Intro\n\n-\n  [ ] multiline";
    const view = mountView(doc, 0);

    const boxes = checkboxes(view);
    expect(boxes).toHaveLength(1);
    fireEvent.click(boxes[0]);
    expect(view.state.doc.toString()).toBe("Intro\n\n-\n  [x] multiline");
  });

  it("does not turn tasks inside frontmatter or fenced code blocks into checkboxes", () => {
    const doc = [
      "---",
      "notes:",
      "  - [ ] frontmatter item",
      "---",
      "```md",
      "- [ ] fenced item",
      "```",
      "- [ ] real item",
    ].join("\n");
    const view = mountView(doc, 0);

    expect(checkboxes(view)).toHaveLength(1);
    fireEvent.click(checkboxes(view)[0]);
    expect(view.state.doc.toString()).toContain("  - [ ] frontmatter item");
    expect(view.state.doc.toString()).toContain("- [ ] fenced item");
    expect(view.state.doc.toString()).toContain("- [x] real item");
  });

  it("disables checkboxes and ignores clicks under EditorState.readOnly and updates when toggled", () => {
    const readOnlyCompartment = new Compartment();
    const doc = "Intro\n- [ ] Locked task\n- [x] Done task";
    const view = mountView(doc, 0, [readOnlyCompartment.of(EditorState.readOnly.of(true))]);

    const lockedBoxes = checkboxes(view);
    expect(lockedBoxes).toHaveLength(2);
    expect(lockedBoxes[0].disabled).toBe(true);
    expect(lockedBoxes[1].disabled).toBe(true);

    // Even a synthetic click or change event leaves the document untouched.
    fireEvent.click(lockedBoxes[0]);
    fireEvent.change(lockedBoxes[0], { target: { checked: true } });
    expect(view.state.doc.toString()).toBe(doc);
    expect(checkboxes(view)[0].checked).toBe(false);

    // Reconfiguring readOnly to false re-enables the checkboxes.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(false)),
    });
    expect(checkboxes(view)[0].disabled).toBe(false);
    fireEvent.click(checkboxes(view)[0]);
    expect(view.state.doc.toString()).toBe("Intro\n- [x] Locked task\n- [x] Done task");

    // Reconfiguring readOnly back to true disables them again.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
    });
    expect(checkboxes(view)[0].disabled).toBe(true);
  });

  it("keeps task checkboxes concealed at the cursor in read-only and never renders a bullet on task items", () => {
    const readOnlyCompartment = new Compartment();
    const doc = "- bullet parent\n  - [ ] nested task\n- [x] root task";
    const rootMarkerPos = doc.indexOf("- [x]");
    const view = mountView(doc, rootMarkerPos, [
      readOnlyCompartment.of(EditorState.readOnly.of(false)),
    ]);

    // Editable with cursor on `- [x]`: raw marker is revealed, no bullet on the task item,
    // while the non-task bullet parent still renders a bullet widget.
    expect(checkboxes(view)).toHaveLength(1);
    expect(lineTexts(view)[0]).toBe("• bullet parent");
    expect(lineTexts(view)[2]).toBe("- [x] root task");
    expect(view.contentDOM.querySelectorAll(".cm-md-bullet")).toHaveLength(1);

    // Locking via Compartment with cursor on `- [x]` conceals it to a disabled checkbox immediately.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
    });
    expect(checkboxes(view)).toHaveLength(2);
    expect(checkboxes(view)[1].disabled).toBe(true);
    expect(lineTexts(view)[2]).toBe(" root task");
    expect(view.contentDOM.querySelectorAll(".cm-md-bullet")).toHaveLength(1);

    // Unlocking reveals `- [x]` immediately without moving the cursor.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(false)),
    });
    expect(checkboxes(view)).toHaveLength(1);
    expect(lineTexts(view)[2]).toBe("- [x] root task");
    expect(view.contentDOM.querySelectorAll(".cm-md-bullet")).toHaveLength(1);
  });

  it("names each checkbox from its stripped first-line task text, updates on edit, and falls back when empty", () => {
    const doc = [
      "Tail",
      "- [ ] Ship **feature**",
      "- [ ] Review [docs](https://example.com) and `code` ~~old~~ ![pic](a.png)",
      "- [ ] Read [[Spec|the spec]] and [[Notes]]",
      "- [ ] Keep trailing #",
      "- [ ] Fix user_id **now**",
      "- [ ] Call _soon_",
      "- [ ] First line",
      "  continuation line",
      "- [ ] ",
      "- [ ] ****",
    ].join("\n");
    const view = mountView(doc, 0);

    const boxes = checkboxes(view);
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual([
      "Ship feature",
      "Review docs and code old pic",
      "Read the spec and Notes",
      "Keep trailing #",
      "Fix user_id now",
      "Call soon",
      "First line",
      "Toggle task",
      "Toggle task",
    ]);

    // Editing the task text updates the existing checkbox's accessible name in place.
    const firstBox = boxes[0];
    const from = doc.indexOf("Ship **feature**");
    view.dispatch({
      changes: { from, to: from + "Ship **feature**".length, insert: "Deploy `release`" },
    });
    expect(checkboxes(view)[0]).toBe(firstBox);
    expect(firstBox.getAttribute("aria-label")).toBe("Deploy release");
  });
});
