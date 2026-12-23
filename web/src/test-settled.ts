import { act } from "@testing-library/react";
import type { SetupServer } from "msw/node";

/** Turns of the event loop without a request, an answer or a transaction that count as settled. */
const QUIET_TURNS = 20;

// Taken here because a test can install fake timers.
const realSetTimeout = globalThis.setTimeout;

let activity = 0;
let openTransactions = 0;

function noteActivity(): void {
  activity += 1;
}

/** Makes `settled` see the requests this mock API receives and answers. */
export function watchRequests(server: SetupServer): void {
  server.events.on("request:start", noteActivity);
  server.events.on("response:mocked", noteActivity);
}

const { transaction } = Object.getOwnPropertyDescriptors(IDBDatabase.prototype);
IDBDatabase.prototype.transaction = function (this: IDBDatabase, ...args) {
  const started = transaction.value!.apply(this, args);
  openTransactions += 1;
  const ended = () => {
    openTransactions -= 1;
    noteActivity();
  };
  started.addEventListener("complete", ended);
  started.addEventListener("abort", ended);
  return started;
};

/**
 * Waits until the app has nothing left to do, to then assert that something did not happen. It
 * counts turns of the event loop, not time, so a busy machine cannot cut the wait short. A request
 * whose handler the test holds back does not keep it waiting. Work behind a delay of the app's own
 * (a debounce, a retry) needs fake timers moved past that delay first.
 */
export async function settled(): Promise<void> {
  await act(() => quietTurns(() => new Promise((resolve) => realSetTimeout(resolve, 0))));
}

/** One turn of the event loop, without the 1 ms a timeout takes at least. */
export function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** `settled` for a test that renders nothing and calls it thousands of times. */
export function settledWithoutReact(): Promise<void> {
  return quietTurns(nextTurn);
}

async function quietTurns(turn: () => Promise<unknown>): Promise<void> {
  let seen = activity;
  for (let quiet = 0; quiet < QUIET_TURNS; quiet += 1) {
    await turn();
    if (activity !== seen || openTransactions > 0) {
      seen = activity;
      quiet = -1;
    }
  }
}
