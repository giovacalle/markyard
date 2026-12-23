import { AsyncLocalStorage } from "node:async_hooks";
import { notifyManager, onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import * as fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { isTooLarge, type DriveNode } from "./api";
import {
  pendingVersions,
  readAllPendingWrites,
  readCachedFile,
  readPendingWrite,
  resetLocalCacheForTests,
} from "./localCache";
import { loadNoteContent } from "./noteContent";
import { OpsQueue } from "./opsQueue";
import { isPermanentSyncError, SyncQueue } from "./syncQueue";
import { MODIFIED } from "./test-app";
import { setOnline } from "./test-online";
import { nextTurn, settledWithoutReact } from "./test-settled";
import { childrenKey } from "./treeCache";

/**
 * Random sequences of edits, renames, lost answers, offline periods and closed tabs, on the real
 * queues and a server in memory. Every edit adds a word of its own, so one rule covers them all:
 * a word that was typed and not discarded ends up in the vault. See docs/agents/testing.md.
 */

/** Which tab the running code belongs to: all tabs share this one page. */
const currentTab = new AsyncLocalStorage<Tab>();

type Content = { text: string; revision: string };

const wordsOf = (text: string): string[] => text.split(" ").filter((word) => word !== "");

/** `text` with the words of `other` it does not have. */
function merge(text: string, other: string): string {
  const words = wordsOf(text);
  return [...words, ...wordsOf(other).filter((word) => !words.includes(word))].join(" ");
}

interface HeldRequest {
  tab: Tab;
  method: string;
  handle: () => Response;
  /** Set once the server handled the request: the answer is on its way. */
  answer?: Response;
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
}

/** A vault with one note, which holds every request until the test lets it go on. */
class Vault {
  id: string;
  text = "start";
  private version = 1;
  readonly requests: HeldRequest[] = [];
  /** Requests this vault cannot answer: a mistake in this file, not in the app. */
  readonly unexpected: string[] = [];
  /** Whether a tab never learned that this vault took its text. */
  hasLostSave = false;

  /** `pathIds`: the id is the note's path, as on S3, so a rename changes it. */
  constructor(private readonly pathIds: boolean) {
    this.id = pathIds ? "s3:n0.md" : "doc";
  }

  get revision(): string {
    return `"v${this.version}"`;
  }

  write(text: string): void {
    this.text = text;
    this.version += 1;
  }

  fetch = (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const handle = () => this.handle(init.method ?? "GET", url, init);
    const tab = currentTab.getStore();
    if (tab === undefined) {
      this.unexpected.push(`${url} from no tab`);
      return Promise.reject(new Error("no tab"));
    }
    return new Promise((resolve, reject) => {
      // A closed tab runs no more code, so nothing may come out of its requests.
      if (tab.closed) {
        return;
      }
      const request: HeldRequest = {
        tab,
        method: init.method ?? "GET",
        handle,
        resolve,
        reject,
      };
      this.requests.push(request);
      init.signal?.addEventListener("abort", () => {
        if (!tab.closed) {
          this.lose(request);
          reject(new DOMException("Aborted", "AbortError"));
        }
      });
    });
  };

  /**
   * Known gap: when the answer to a rename on S3 is lost, the app retries under the old path, gets
   * a 404 and never learns the new one. So here that answer always arrives, late at most.
   */
  private mustArrive(request: HeldRequest): boolean {
    return this.pathIds && request.method === "PATCH" && request.answer !== undefined;
  }

  answerRenames(tab: Tab): void {
    this.requests
      .filter((request) => request.tab === tab && this.mustArrive(request))
      .forEach((request) => this.advance(request));
  }

  forgetTab(tab: Tab): void {
    this.requests.filter((request) => request.tab === tab).forEach((request) => this.lose(request));
  }

  private lose(request: HeldRequest): void {
    this.hasLostSave ||= request.method === "PUT" && request.answer?.ok === true;
    this.forget(request);
  }

  private forget(request: HeldRequest): void {
    const index = this.requests.indexOf(request);
    if (index !== -1) {
      this.requests.splice(index, 1);
    }
  }

  /** The server handles the request, or its answer arrives if it already did. */
  advance(request: HeldRequest): void {
    if (request.answer === undefined) {
      request.answer = request.handle();
      return;
    }
    this.forget(request);
    request.resolve(request.answer);
  }

  /** The connection drops: the client cannot tell whether the server handled the request. */
  drop(request: HeldRequest): void {
    if (this.mustArrive(request)) {
      this.advance(request);
      return;
    }
    this.lose(request);
    request.reject(new TypeError("Failed to fetch"));
  }

  dropAll(): void {
    while (this.requests.length > 0) {
      this.drop(this.requests[0]!);
    }
  }

  private handle(method: string, url: string, init: RequestInit): Response {
    const fail = (status: number, code: string) =>
      Response.json({ code, message: code }, { status });
    const [, id, content] = /\/api\/files\/([^/?]+)(\/content)?/.exec(url) ?? [];
    if (id === undefined) {
      this.unexpected.push(`${method} ${url}`);
      return fail(500, "unexpected");
    }
    if (decodeURIComponent(id) !== this.id) {
      return fail(404, "not_found");
    }
    const headers = () => ({ ETag: this.revision });
    if (method === "PATCH") {
      const { name } = JSON.parse(init.body as string) as { name: string };
      if (this.pathIds) {
        // S3 renames with a copy, which keeps the ETag.
        this.id = `s3:${name}`;
      } else {
        this.version += 1;
      }
      const node: DriveNode = { id: this.id, name, kind: "markdown", modifiedTime: MODIFIED };
      return Response.json(node, { headers: headers() });
    }
    if (content === undefined) {
      this.unexpected.push(`${method} ${url}`);
      return fail(500, "unexpected");
    }
    if (method === "PUT") {
      if (new Headers(init.headers).get("If-Match") !== this.revision) {
        return fail(412, "conflict");
      }
      this.write(new TextDecoder().decode(init.body as Uint8Array));
      return new Response(null, { status: 204, headers: headers() });
    }
    if (new Headers(init.headers).get("If-None-Match") === this.revision) {
      return new Response(null, { status: 304, headers: headers() });
    }
    return new Response(this.text, { headers: headers() });
  }
}

/** One browser tab with the note open: what `App` and `DocumentView` do, without rendering. */
class Tab {
  private readonly queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  private fileId: string;
  readonly syncQueue = new SyncQueue(this.queryClient);
  readonly opsQueue = new OpsQueue(this.queryClient, this.syncQueue);
  private readonly observer;
  private shown: { base: Content; saved: string; draft: string } | undefined;
  private lastRemote: Content | undefined;
  private lastDiscard = 0;
  private isDiscarding = false;
  closed = false;

  /** `discarded` gets the words the user dropped from this tab. */
  constructor(
    private readonly vault: Vault,
    private readonly discarded: Set<string>,
  ) {
    this.fileId = vault.id;
    const { fileId } = this;
    this.queryClient.setQueryData(childrenKey("root"), [
      { id: fileId, name: "note.md", kind: "markdown", modifiedTime: MODIFIED },
    ]);
    this.syncQueue.setOnLocalFileFlush(() => void this.opsQueue.flushAll());
    this.observer = new QueryObserver(this.queryClient, this.query());
    this.inside(() => {
      // As `useQuery` does: the view never hears of a save that is only half done.
      this.observer.subscribe(notifyManager.batchCalls(() => this.render()));
      this.syncQueue.subscribe(() => this.render());
      this.opsQueue.onIdRemapped(({ localId, realId }) => {
        if (localId === this.fileId) {
          this.fileId = realId;
          this.observer.setOptions(this.query());
          this.render();
        }
      });
      void this.start();
    });
  }

  /** Runs `action` as code of this tab. */
  inside<T>(action: () => T): T {
    return currentTab.run(this, action);
  }

  private async start(): Promise<void> {
    const { fileId } = this;
    void readCachedFile(fileId).then((cached) => {
      const key = ["files", fileId, "content"];
      if (cached !== undefined && this.queryClient.getQueryData(key) === undefined) {
        const { text, revision } = cached;
        this.queryClient.setQueryData(key, { text, revision }, { updatedAt: 1 });
      }
    });
    await Promise.all([this.opsQueue.hydrate(false), this.syncQueue.hydrate(false)]);
    await this.flush();
  }

  async flush(): Promise<void> {
    await this.opsQueue.flushAll();
    await this.syncQueue.flushAll();
  }

  /** What `App` does when the connection is back. */
  async reconnect(): Promise<void> {
    await this.opsQueue.flushAll();
    void this.syncQueue.flushAll();
    this.refetch();
  }

  /** The query of `DocumentView`. */
  private query() {
    const { fileId, queryClient, syncQueue } = this;
    return {
      queryKey: ["files", fileId, "content"],
      staleTime: 30_000,
      gcTime: 0,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        loadNoteContent(fileId, signal, { queryClient, syncQueue }),
    };
  }

  /** How `DocumentSession` takes up the content of the query. */
  private render(): void {
    const remote = this.queryClient.getQueryData<Content>(["files", this.fileId, "content"]);
    if (remote === undefined) {
      return;
    }
    const state = this.syncQueue.getFileState(this.fileId);
    const discardVersion = this.syncQueue.discardVersion(this.fileId);
    const adopt = () => {
      this.shown = { base: remote, saved: remote.text, draft: remote.text };
    };
    const discarded = discardVersion !== this.lastDiscard;
    this.lastDiscard = discardVersion;
    if (this.shown !== undefined && discarded && this.isDiscarding) {
      this.isDiscarding = false;
      // Typed in the moment the discard took, and not saved: it goes with the text it was typed in.
      const saved = wordsOf(this.shown.saved);
      wordsOf(this.shown.draft)
        .filter((word) => !saved.includes(word))
        .forEach((word) => this.discarded.add(word));
    }
    if (this.shown === undefined || discarded) {
      this.lastRemote = remote;
      adopt();
      return;
    }
    if (remote === this.lastRemote) {
      return;
    }
    const { shown } = this;
    if (
      (state.status === "synced" && remote.text === shown.saved) ||
      (remote.text === shown.draft && remote.revision !== shown.base.revision)
    ) {
      this.lastRemote = remote;
      shown.base = remote;
      return;
    }
    if (shown.draft !== shown.saved || ["pending", "syncing", "error"].includes(state.status)) {
      if (shown.base.revision === "" && remote.text === shown.base.text) {
        shown.base = remote;
      }
      return;
    }
    this.lastRemote = remote;
    adopt();
  }

  get draft(): string {
    return this.shown?.draft ?? "";
  }

  private get blocksNewSave(): boolean {
    const state = this.syncQueue.getFileState(this.fileId);
    return (
      state.status === "error" && isPermanentSyncError(state.error) && !isTooLarge(state.error)
    );
  }

  /** Answers whether the note was open to type into. */
  type(word: string): boolean {
    if (this.shown === undefined) {
      return false;
    }
    this.shown.draft = `${this.shown.draft} ${word}`;
    return true;
  }

  /** Autosave, or the save made on `leaving` the note, which an open conflict does not stop. */
  save(leaving = false): void {
    const { shown } = this;
    if (shown === undefined || shown.draft === shown.saved || (this.blocksNewSave && !leaving)) {
      return;
    }
    const knownText = shown.saved;
    shown.saved = shown.draft;
    this.syncQueue.enqueueSave(this.fileId, shown.draft, shown.base.revision, shown.base.text, {
      knownText,
    });
  }

  rename(name: string): void {
    void this.opsQueue.renameFile(this.fileId, name).catch(() => undefined);
  }

  refetch(): void {
    void this.observer.refetch();
  }

  /** "Discard" in the sync inspector. Answers whether there was an edit to discard. */
  discard(): boolean {
    if (!this.syncQueue.hasPendingForFile(this.fileId)) {
      return false;
    }
    this.isDiscarding = true;
    void this.syncQueue.discardFile(this.fileId);
    return true;
  }

  /** On a conflict, takes the server's text or merges it with the draft. */
  async resolveConflict(how: "reload" | "merge", remote: Content): Promise<void> {
    const { shown } = this;
    if (shown === undefined) {
      return;
    }
    void this.syncQueue.discardFile(this.fileId, remote.revision, remote.text, shown.saved);
    if (how === "reload") {
      this.shown = { base: remote, saved: remote.text, draft: remote.text };
      this.queryClient.setQueryData(["files", this.fileId, "content"], remote);
      return;
    }
    const merged = merge(remote.text, shown.draft);
    this.shown = { base: remote, saved: merged, draft: merged };
    this.syncQueue.enqueueSave(this.fileId, merged, remote.revision, remote.text, {
      knownText: remote.text,
    });
  }

  get hasConflict(): boolean {
    const state = this.syncQueue.getFileState(this.fileId);
    return this.shown !== undefined && state.status === "error" && this.blocksNewSave;
  }

  /** Merges the edit another tab made apart from this one, if any. */
  async mergeOtherTab(): Promise<void> {
    const row = await readPendingWrite(this.fileId);
    const { shown } = this;
    if (row?.diverged !== true || shown === undefined) {
      return;
    }
    const other = pendingVersions(row).find((version) => version.text !== shown.saved);
    if (other === undefined) {
      return;
    }
    const merged = merge(shown.draft, other.text);
    const knownText = shown.saved;
    this.shown = { base: shown.base, saved: merged, draft: merged };
    this.syncQueue.enqueueSave(this.fileId, merged, shown.base.revision, shown.base.text, {
      knownText,
      mergedText: other.text,
    });
  }

  /** The tab closes once its last edit is stored. */
  async close(): Promise<void> {
    this.inside(() => this.save(true));
    this.vault.answerRenames(this);
    await settledWithoutReact();
    this.closed = true;
    this.vault.forgetTab(this);
    this.observer.destroy();
    this.opsQueue.dispose();
    this.syncQueue.dispose();
  }
}

type Step = { tab: number; turns: number } & (
  | { do: "type" | "typeAndSave" | "save" | "rename" | "refetch" | "discard" }
  | { do: "reload" | "merge" | "mergeOtherTab" | "reopen" | "openSecond" }
  | { do: "offline" | "online" | "editElsewhere" }
  | { do: "advance" | "drop"; request: number }
);

class Run {
  readonly vault: Vault;
  private tabs: Tab[] = [];
  private words = 0;
  private names = 0;
  private readonly typed = new Set(["start"]);
  private readonly discarded = new Set<string>();
  /**
   * Whether something happened that may end in a conflict: an edit in two places, or a discard,
   * since what is saved before it took still holds the text it drops. So may a lost save.
   */
  private mayConflict = false;
  private falseConflicts = 0;

  constructor(private readonly pathIds: boolean) {
    this.vault = new Vault(pathIds);
    vi.stubGlobal("fetch", this.vault.fetch);
    this.tabs.push(new Tab(this.vault, this.discarded));
  }

  private word(): string {
    this.words += 1;
    const word = `w${this.words}`;
    this.typed.add(word);
    return word;
  }

  private type(tab: Tab): void {
    const word = `w${this.words + 1}`;
    if (tab.type(word)) {
      this.word();
    }
  }

  private discardWords(tab: Tab, kept: string): void {
    for (const word of wordsOf(tab.draft)) {
      if (!wordsOf(kept).includes(word)) {
        this.discarded.add(word);
      }
    }
  }

  async step(step: Step): Promise<void> {
    const tab = this.tabs[step.tab % this.tabs.length]!;
    await tab.inside(() => this.act(step, tab));
    for (let turn = 0; turn < step.turns; turn += 1) {
      await nextTurn();
    }
    this.noteFalseConflict();
  }

  private noteFalseConflict(): void {
    if (!this.mayConflict && !this.vault.hasLostSave && this.tabs.some((tab) => tab.hasConflict)) {
      this.falseConflicts += 1;
    }
  }

  private async act(step: Step, tab: Tab): Promise<void> {
    const { vault } = this;
    switch (step.do) {
      case "type":
        this.type(tab);
        break;
      case "typeAndSave":
        this.type(tab);
        tab.save();
        break;
      case "save":
        tab.save();
        break;
      case "rename":
        this.names += 1;
        tab.rename(`n${this.names}.md`);
        break;
      case "refetch":
        tab.refetch();
        break;
      case "discard":
        if (tab.discard()) {
          this.mayConflict = true;
          this.discardWords(tab, vault.text);
        }
        break;
      case "reload":
      case "merge":
        if (tab.hasConflict) {
          if (step.do === "reload") {
            this.discardWords(tab, vault.text);
          }
          await tab.resolveConflict(step.do, { text: vault.text, revision: vault.revision });
        }
        break;
      case "mergeOtherTab":
        await tab.mergeOtherTab();
        break;
      case "reopen":
        await tab.close();
        this.tabs[this.tabs.indexOf(tab)] = new Tab(vault, this.discarded);
        break;
      case "openSecond":
        // On S3 another tab does not learn the note's new id, so it stays with one.
        if (!this.pathIds && this.tabs.length === 1) {
          this.mayConflict = true;
          this.tabs.push(new Tab(vault, this.discarded));
        }
        break;
      case "offline":
      case "online":
        this.setOnline(step.do === "online");
        break;
      case "editElsewhere":
        this.mayConflict = true;
        vault.write(`${vault.text} ${this.word()}`);
        break;
      case "advance":
      case "drop": {
        const request = vault.requests[step.request % Math.max(1, vault.requests.length)];
        if (request !== undefined) {
          vault[step.do](request);
        }
        break;
      }
    }
  }

  private setOnline(online: boolean): void {
    setOnline(online);
    onlineManager.setOnline(online);
    if (online) {
      this.tabs.forEach((tab) => tab.inside(() => void tab.reconnect()));
      return;
    }
    this.vault.dropAll();
  }

  async answerAll(): Promise<void> {
    await settledWithoutReact();
    while (this.vault.requests.length > 0) {
      this.vault.advance(this.vault.requests[0]!);
      await settledWithoutReact();
    }
  }

  /** Closes every tab, then opens the note again and solves its conflicts by keeping both texts. */
  async finish(): Promise<void> {
    for (const tab of this.tabs) {
      await tab.close();
    }
    this.tabs = [];
    this.setOnline(true);
    const tab = new Tab(this.vault, this.discarded);
    this.tabs = [tab];
    await this.answerAll();
    for (let round = 0; round < 8 && (await readAllPendingWrites()).length > 0; round += 1) {
      this.noteFalseConflict();
      await tab.inside(async () => {
        if (tab.hasConflict) {
          const { text, revision } = this.vault;
          await tab.resolveConflict("merge", { text, revision });
        } else {
          await tab.mergeOtherTab();
        }
        void tab.flush();
      });
      await this.answerAll();
    }
    await tab.close();
  }

  async check(): Promise<void> {
    const inVault = wordsOf(this.vault.text);
    const lost = [...this.typed].filter(
      (word) => !inVault.includes(word) && !this.discarded.has(word),
    );
    expect(this.vault.unexpected).toEqual([]);
    expect(this.falseConflicts).toBe(0);
    expect({ lost, unsent: await readAllPendingWrites() }).toEqual({ lost: [], unsent: [] });
  }
}

const step: fc.Arbitrary<Step> = fc
  .tuple(
    fc.nat({ max: 1 }),
    fc.oneof({ withCrossShrink: true }, fc.constant(0), fc.nat({ max: 12 }), fc.constant(60)),
    fc.oneof(
      ...(
        [
          ["typeAndSave", 6],
          ["type", 1],
          ["save", 1],
          ["rename", 3],
          ["refetch", 1],
          ["discard", 1],
          ["reload", 1],
          ["merge", 1],
          ["mergeOtherTab", 1],
          ["reopen", 1],
          ["openSecond", 1],
          ["offline", 1],
          ["online", 2],
          ["editElsewhere", 1],
        ] as const
      ).map(([name, weight]) => ({ weight, arbitrary: fc.constant({ do: name }) })),
      {
        weight: 8,
        arbitrary: fc.record({ do: fc.constant("advance" as const), request: fc.nat({ max: 3 }) }),
      },
      {
        weight: 1,
        arbitrary: fc.record({ do: fc.constant("drop" as const), request: fc.nat({ max: 3 }) }),
      },
    ),
  )
  .map(([tab, turns, action]) => ({ ...action, tab, turns }) as Step);

beforeEach(() => {
  // One turn, as the steps count: the timeout used by default lasts longer than many of them.
  notifyManager.setScheduler((notify) => setImmediate(notify));
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const runs = Number(process.env.SYNC_FUZZ_RUNS ?? 200);
const seed = process.env.SYNC_FUZZ_SEED;

it.each([
  ["stable ids (Drive)", false],
  ["path ids (S3)", true],
])(
  "keeps every edit with %s",
  async (_name, pathIds) => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
        await resetLocalCacheForTests();
        setOnline(true);
        onlineManager.setOnline(true);
        const run = new Run(pathIds);
        await run.answerAll();
        for (const next of steps) {
          await run.step(next);
        }
        await run.finish();
        await run.check();
      }),
      { numRuns: runs, seed: seed === undefined ? 1 : Number(seed) },
    );
  },
  600_000,
);
