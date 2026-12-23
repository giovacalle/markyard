import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { lazyDialog, lazyPanel } from "./components/lazyView";

const Panel = ({ text }: { text: string }) => <p>{text}</p>;
const Dialog = (_props: { onClose: () => void }) => <p>dialog</p>;

describe("lazy views", () => {
  it("asks for the chunk on the first render, then renders at once", async () => {
    const importer = vi.fn(async () => Panel);
    const View = lazyPanel("tasks", importer);
    expect(importer).not.toHaveBeenCalled();

    const { unmount } = render(<View text="ready" />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading tasks…");
    expect(await screen.findByText("ready")).toBeInTheDocument();
    unmount();

    render(<View text="again" />);
    expect(screen.getByText("again")).toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it("renders at once after a preload", async () => {
    const View = lazyPanel("tasks", async () => Panel);
    await View.preload();
    render(<View text="ready" />);
    expect(screen.getByText("ready")).toBeInTheDocument();
  });

  it("says so when a panel cannot be loaded, and asks again the next time", async () => {
    const importer = vi
      .fn(async () => Panel)
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const View = lazyPanel("tasks", importer);
    const { unmount } = render(<View text="ready" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load tasks.");
    unmount();

    render(<View text="ready" />);
    expect(await screen.findByText("ready")).toBeInTheDocument();
  });

  it("shows a dialog that can be closed when a dialog cannot be loaded", async () => {
    const onClose = vi.fn();
    const View = lazyDialog("settings", async (): Promise<typeof Dialog> => {
      throw new TypeError("Failed to fetch");
    });
    render(<View onClose={onClose} />);
    expect(await screen.findByRole("dialog", { name: "Unable to load settings" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });
});
