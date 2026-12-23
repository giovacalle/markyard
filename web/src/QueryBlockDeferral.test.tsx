import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { QueryBlock, QueryVaultDocumentsProvider } from "./components/QueryBlock";
import { executeQuery } from "./queryEngine";

vi.mock("./queryEngine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./queryEngine")>();
  return { ...actual, executeQuery: vi.fn(actual.executeQuery) };
});

// `act` would run deferred renders at once, so these tests render without it.
const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const actEnvironment = environment.IS_REACT_ACT_ENVIRONMENT;
let host: HTMLElement;
let root: Root;

beforeEach(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  environment.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
});

/** Shows a query block; the returned function edits its source, as typing in the fence does. */
function showQuery(initial: string, onContentChange?: () => void): (source: string) => void {
  let setSource = (_source: string) => {};
  function Fence() {
    const [source, set] = useState(initial);
    setSource = set;
    return <QueryBlock source={source} onContentChange={onContentChange} />;
  }
  flushSync(() =>
    root.render(
      <QueryVaultDocumentsProvider>
        <Fence />
      </QueryVaultDocumentsProvider>,
    ),
  );
  return (source) => flushSync(() => setSource(source));
}

it("runs the query for the last of several quick edits, after the edits themselves", async () => {
  const edit = showQuery("type: tasks\nlimit: 1");
  vi.mocked(executeQuery).mockClear();

  edit("type: tasks\nlimit: 2");
  edit("type: tasks\nlimit: 3");
  edit("type: tasks\nlimit: 4");
  expect(executeQuery).not.toHaveBeenCalled();

  await vi.waitFor(() => expect(executeQuery).toHaveBeenCalled());
  expect(vi.mocked(executeQuery).mock.calls.map(([query]) => query.limit)).toEqual([4]);
});

it("reports its content as settled when an edit is undone before the query runs", () => {
  const onContentChange = vi.fn();
  const edit = showQuery("type: tasks\nlimit: 1", onContentChange);

  edit("type: tasks\nlimit: 12");
  onContentChange.mockClear();
  edit("type: tasks\nlimit: 1");
  expect(onContentChange).toHaveBeenCalled();
});
