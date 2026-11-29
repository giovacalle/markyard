import { useEffect, useState } from "react";

export interface LazyModule<T> {
  loaded: T | null;
  load: () => Promise<T>;
}

/** Imports on the first `load()` and caches the value; a failed import is retried on the next call. */
export function lazyModule<T>(importer: () => Promise<T>): LazyModule<T> {
  let pending: Promise<T> | null = null;
  const module: LazyModule<T> = {
    loaded: null,
    load: () => {
      pending ??= importer().then(
        (value) => {
          module.loaded = value;
          return value;
        },
        (error: unknown) => {
          pending = null;
          throw error;
        },
      );
      return pending;
    },
  };
  return module;
}

/** A module that is already part of the importing chunk. */
export function loadedModule<T>(value: T): LazyModule<T> {
  return { loaded: value, load: () => Promise.resolve(value) };
}

/** Loads `module` the first time `needed` turns true; renders without it until then. */
export function useLazyModule<T>(needed: boolean, module: LazyModule<T>): T | null {
  const [value, setValue] = useState<T | null>(module.loaded);
  useEffect(() => {
    if (!needed || value !== null) {
      return;
    }
    let active = true;
    module.load().then(
      (loaded) => active && setValue(loaded),
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [needed, value, module]);
  return needed ? value : null;
}
