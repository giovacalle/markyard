import { act } from "@testing-library/react";
import { HttpResponse, type RequestHandler } from "msw";
import { setupServer, type SetupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, vi } from "vite-plus/test";
import type { DriveNode, NodeKind } from "./api";
import { watchRequests } from "./test-settled";

/**
 * Starts a mock API for the test file that calls this at its top level. `handlers` answer in every
 * test, those added with `server.use` in one test only; any other request is an error.
 */
export function startServer(...handlers: RequestHandler[]): SetupServer {
  const server = setupServer(...handlers);
  watchRequests(server);
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());
  return server;
}

/** The modification time of a `node` that does not give its own. */
export const MODIFIED = "2026-11-20T12:00:00.000Z";

/** Returns a `node` function whose nodes were last modified at `defaultTime`. */
export function nodesModifiedAt(defaultTime: string) {
  return (
    id: string,
    name: string,
    kind: NodeKind = "markdown",
    modifiedTime = defaultTime,
  ): DriveNode => ({ id, name, kind, modifiedTime });
}

/** A file or folder as the API lists it. */
export const node = nodesModifiedAt(MODIFIED);

/** The API's answer to a request for a note's text. */
export function contentResponse(body: BodyInit, etag = '"etag-1"') {
  return new HttpResponse(body, {
    status: 200,
    headers: { "Content-Type": "application/octet-stream", ETag: etag },
  });
}

function pressWithMeta(key: string): void {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }),
    );
  });
}

/** Saves the open note with Cmd+S. */
export function pressSave(): void {
  pressWithMeta("s");
}

/** Opens the command palette with Cmd+K. */
export function pressCmdK(): void {
  pressWithMeta("k");
}

/** A promise settled by the test. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Makes every write to the named stores fail as it does when the storage quota is used up. */
export function fillStorage(...stores: string[]) {
  const spies = (["put", "add"] as const).map((method) => {
    const original = IDBObjectStore.prototype[method];
    return vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (stores.includes(this.name)) {
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      }
      return key === undefined ? original.call(this, value) : original.call(this, value, key);
    });
  });
  return {
    free: () => spies.forEach((spy) => spy.mockRestore()),
    attempts: () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
  };
}
