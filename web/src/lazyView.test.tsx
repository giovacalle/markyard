import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { lazyDialog, lazyPanel } from "./components/lazyView";

const Panel = ({ text }: { text: string; header?: ReactNode }) => <p>{text}</p>;
const Dialog = (_props: { onClose: () => void }) => <p>dialog</p>;
const failedFetch = () => Promise.reject(new TypeError("Failed to fetch"));

describe("lazy views", () => {
  it("asks for the chunk on the first render and keeps the header meanwhile", async () => {
    const importer = vi.fn(async () => Panel);
    const View = lazyPanel("tasks", importer);
    expect(importer).not.toHaveBeenCalled();

    render(<View text="ready" header={<button type="button">Open sidebar</button>} />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading tasks…");
    expect(screen.getByRole("button", { name: "Open sidebar" })).toBeInTheDocument();
    expect(await screen.findByText("ready")).toBeInTheDocument();
  });

  it("renders at once after a preload, without a second import", async () => {
    const importer = vi.fn(async () => Panel);
    const View = lazyPanel("tasks", importer);
    await View.preload();
    render(<View text="ready" />);
    expect(screen.getByText("ready")).toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it("offers a reload and keeps the header when a panel cannot be loaded", async () => {
    const View = lazyPanel<{ text: string; header?: ReactNode }>("tasks", failedFetch);
    render(<View text="ready" header={<button type="button">Open sidebar</button>} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load tasks.");
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open sidebar" })).toBeInTheDocument();
  });

  it("asks again after a failed preload", async () => {
    const importer = vi.fn(async () => Panel).mockImplementationOnce(failedFetch);
    const View = lazyPanel("tasks", importer);
    await expect(View.preload()).rejects.toThrow("Failed to fetch");
    render(<View text="ready" />);
    expect(await screen.findByText("ready")).toBeInTheDocument();
  });

  it("shows a dialog that can be closed while a dialog loads", () => {
    const onClose = vi.fn();
    const View = lazyDialog("settings", () => new Promise<typeof Dialog>(() => {}));
    render(<View onClose={onClose} />);
    expect(screen.getByRole("dialog", { name: "Loading settings…" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("offers a reload when a dialog cannot be loaded", async () => {
    const onClose = vi.fn();
    const View = lazyDialog<{ onClose: () => void }>("settings", failedFetch);
    render(<View onClose={onClose} />);
    expect(await screen.findByRole("dialog", { name: "Unable to load settings" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });
});
