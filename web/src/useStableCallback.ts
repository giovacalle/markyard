import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * `callback` behind an identity that never changes, so memoized children do not render when only
 * the callback does. Call it from event handlers, not while rendering.
 */
export function useStableCallback<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(callback);
  useLayoutEffect(() => {
    latest.current = callback;
  });
  return useCallback((...args: Args) => latest.current(...args), []);
}
