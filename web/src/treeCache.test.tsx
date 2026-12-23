import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, renderHook, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { DriveNode } from "./api";
import { childrenKey, useNodeFolderPath, useNodeFolderSegments, useNodeName } from "./treeCache";

const root: DriveNode = { id: "root", name: "Vault", kind: "folder", modifiedTime: "" };
const projects: DriveNode = { id: "f1", name: "Projects", kind: "folder", modifiedTime: "" };
const note: DriveNode = { id: "n1", name: "plan.md", kind: "markdown", modifiedTime: "" };

function NodeReader({ id }: { id: string }) {
  const name = useNodeName(id);
  const path = useNodeFolderPath(id);
  const segments = useNodeFolderSegments(id);
  return <p data-testid="reader">{`${name} | ${path} | ${segments?.join("/")}`}</p>;
}

/** Mounts a folder listing query, as an expanding tree folder does. */
function MountsQuery() {
  useQuery({ queryKey: childrenKey("f2"), queryFn: () => new Promise<never>(() => {}) });
  return null;
}

let showMountsQuery: (show: boolean) => void = () => {};

function Harness() {
  const [show, setShow] = useState(false);
  showMountsQuery = setShow;
  return (
    <>
      {show ? <MountsQuery /> : null}
      <NodeReader id={note.id} />
    </>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("tree cache hooks", () => {
  it("do not update the reading component while another component mounts a query", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["root"], root);
    queryClient.setQueryData(childrenKey(root.id), [projects]);
    queryClient.setQueryData(childrenKey(projects.id), [note]);
    const consoleError = vi.spyOn(console, "error");

    render(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("reader")).toHaveTextContent("plan.md | Projects | Projects");

    // The renames are still uncommitted when the mounting observer notifies the cache.
    act(() => {
      queryClient.setQueryData(childrenKey(root.id), [{ ...projects, name: "Work" }]);
      queryClient.setQueryData(childrenKey(projects.id), [{ ...note, name: "roadmap.md" }]);
      showMountsQuery(true);
    });

    expect(screen.getByTestId("reader")).toHaveTextContent("roadmap.md | Work | Work");
    const renderPhaseUpdates = consoleError.mock.calls.filter((args) =>
      String(args[0]).includes("Cannot update a component"),
    );
    expect(renderPhaseUpdates).toEqual([]);
    queryClient.clear();
  });

  it("look at the tree once for many listings set in one go, and not for a fetch that starts", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["root"], root);
    queryClient.setQueryData(childrenKey(root.id), [projects]);
    queryClient.setQueryData(childrenKey(projects.id), [note]);
    const { result } = renderHook(() => useNodeFolderPath(note.id), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });
    expect(result.current).toBe("Projects");
    const treeReads = vi.spyOn(queryClient, "getQueriesData");

    await act(() => queryClient.invalidateQueries({ queryKey: ["folders"] }));
    expect(treeReads).not.toHaveBeenCalled();

    await act(async () => {
      queryClient.setQueryData(childrenKey("other"), []);
    });
    const readsForOne = treeReads.mock.calls.length;
    treeReads.mockClear();
    await act(async () => {
      for (let index = 0; index < 100; index += 1) {
        queryClient.setQueryData(childrenKey(`folder-${index}`), []);
      }
    });
    expect(treeReads).toHaveBeenCalledTimes(readsForOne);
    queryClient.clear();
  });
});
