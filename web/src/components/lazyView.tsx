import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { type ComponentType, useEffect, useState } from "react";
import { type LazyModule, lazyModule } from "../lazyModule";

export type LazyView<P> = ComponentType<P> & {
  /** Fetches and evaluates the chunk ahead of the first open. */
  preload: () => Promise<unknown>;
};

/** Loads `module` on mount and renders it without a pass in between once it is loaded. */
function useLazyComponent<P>(module: LazyModule<ComponentType<P>>) {
  const [View, setView] = useState(() => module.loaded);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (View !== null) return;
    let active = true;
    module.load().then(
      (loaded) => active && setView(() => loaded),
      () => active && setFailed(true),
    );
    return () => {
      active = false;
    };
  }, [module, View]);
  return { View, failed };
}

/** A main panel in its own chunk. */
export function lazyPanel<P extends object>(
  name: string,
  importer: () => Promise<ComponentType<P>>,
): LazyView<P> {
  const module = lazyModule(importer);
  function LazyPanel(props: P) {
    const { View, failed } = useLazyComponent(module);
    if (View !== null) return <View {...props} />;
    return failed ? (
      <p className="p-6 text-sm text-red-600 dark:text-red-400" role="alert">
        {`Unable to load ${name}. Reload the page and try again.`}
      </p>
    ) : (
      <p className="p-6 text-sm text-neutral-500 dark:text-neutral-400" role="status">
        {`Loading ${name}…`}
      </p>
    );
  }
  return Object.assign(LazyPanel, { preload: module.load });
}

/** A dialog in its own chunk. Render it only while it is open, so its chunk waits for that. */
export function lazyDialog<P extends { onClose: () => void }>(
  name: string,
  importer: () => Promise<ComponentType<P>>,
): LazyView<P> {
  const module = lazyModule(importer);
  function LazyDialog(props: P) {
    const { View, failed } = useLazyComponent(module);
    if (View !== null) return <View {...props} />;
    if (!failed) return null;
    return (
      <Dialog open onOpenChange={(open) => !open && props.onClose()}>
        <DialogBackdrop className="fixed inset-0 z-50 bg-neutral-950/50 backdrop-blur-[1px]" />
        <DialogContent className="fixed top-1/2 left-1/2 z-50 w-[min(24rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-neutral-200 bg-white p-5 text-neutral-900 shadow-xl outline-none dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-100">
          <DialogTitle className="text-base font-semibold">{`Unable to load ${name}`}</DialogTitle>
          <DialogDescription className="mt-1 text-sm text-neutral-500 dark:text-neutral-400">
            Reload the page and try again.
          </DialogDescription>
          <div className="mt-4 flex justify-end">
            <DialogClose
              type="button"
              className="rounded-lg border border-neutral-300 px-3 py-1.5 text-sm font-medium hover:bg-neutral-50 dark:border-neutral-700 dark:hover:bg-neutral-800"
            >
              Close
            </DialogClose>
          </div>
        </DialogContent>
      </Dialog>
    );
  }
  return Object.assign(LazyDialog, { preload: module.load });
}
