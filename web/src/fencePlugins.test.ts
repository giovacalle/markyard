import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { act, render, screen } from "@testing-library/react";
import { type ComponentType, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  type FencePlugin,
  type FencePluginProps,
  FENCE_PLUGINS,
  resolveFencePlugin,
} from "./components/fencePlugins";
import { Preview } from "./components/Preview";

const extraPlugins = vi.hoisted((): FencePlugin[] => []);

vi.mock("./components/fencePlugins", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/fencePlugins")>();
  return {
    ...actual,
    resolveFencePlugin: (
      language: string | undefined,
      surface: "preview" | "live-preview",
      plugins = [...actual.FENCE_PLUGINS, ...extraPlugins],
    ) => actual.resolveFencePlugin(language, surface, plugins),
  };
});

afterEach(() => {
  extraPlugins.length = 0;
});

const Dummy: ComponentType<FencePluginProps> = () => null;

function fakePlugin(overrides: Partial<FencePlugin>): FencePlugin {
  return {
    language: "probe",
    surfaces: ["preview"],
    capabilities: ["source"],
    renderer: { loaded: Dummy, load: async () => Dummy },
    ...overrides,
  };
}

describe("resolveFencePlugin", () => {
  it("matches languages and aliases case-insensitively and filters by surface", () => {
    const board = fakePlugin({ language: "board", aliases: ["Kanban"], surfaces: ["preview"] });
    const live = fakePlugin({ language: "live", surfaces: ["live-preview"] });
    const plugins = [board, live];

    expect(resolveFencePlugin("BOARD", "preview", plugins)).toBe(board);
    expect(resolveFencePlugin("kanban", "preview", plugins)).toBe(board);
    expect(resolveFencePlugin("kanban", "live-preview", plugins)).toBeUndefined();
    expect(resolveFencePlugin("Live", "live-preview", plugins)).toBe(live);
    expect(resolveFencePlugin("live", "preview", plugins)).toBeUndefined();
    expect(resolveFencePlugin("ts", "preview", plugins)).toBeUndefined();
    expect(resolveFencePlugin(undefined, "preview", plugins)).toBeUndefined();
  });

  it("registers mermaid, query and kanban on their surfaces", () => {
    expect(resolveFencePlugin("Mermaid", "preview")?.language).toBe("mermaid");
    expect(resolveFencePlugin("mermaid", "live-preview")?.language).toBe("mermaid");
    expect(resolveFencePlugin("QUERY", "live-preview")?.capabilities).toContain("vault-read");
    expect(resolveFencePlugin("Kanban", "preview")?.capabilities).toEqual([
      "source",
      "rewrite-own-fence",
    ]);
    expect(resolveFencePlugin("kanban", "live-preview")?.language).toBe("kanban");
    expect(FENCE_PLUGINS.map((plugin) => plugin.language)).toEqual(["mermaid", "query", "kanban"]);
  });
});

describe("Preview fence plugin host", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function probe() {
    const seen: FencePluginProps[] = [];
    const Probe: ComponentType<FencePluginProps> = (props) => {
      seen.push(props);
      return createElement("output", { "aria-label": "probe" }, props.source);
    };
    return { Probe, seen, last: () => seen[seen.length - 1] };
  }

  it("shows the code block while a lazy renderer loads, then renders the plugin", async () => {
    const { Probe } = probe();
    const load = deferred<ComponentType<FencePluginProps>>();
    extraPlugins.push(fakePlugin({ renderer: { loaded: null, load: () => load.promise } }));

    render(createElement(Preview, { text: "```probe\nA\n```\n" }));
    expect(screen.getByRole("figure", { name: "probe code" })).toHaveTextContent("A");

    await act(async () => load.resolve(Probe));
    expect(screen.getByRole("status", { name: "probe" })).toHaveTextContent("A");
    expect(screen.queryByRole("figure")).toBeNull();
  });

  it("starts loading a lazy renderer before the note's code blocks render", () => {
    // Whether the fence's code block was already on screen at each load call.
    const blockShown: boolean[] = [];
    const load = () => {
      blockShown.push(document.querySelector("figure.code-block") !== null);
      return new Promise<ComponentType<FencePluginProps>>(() => undefined);
    };
    extraPlugins.push(fakePlugin({ renderer: { loaded: null, load } }));

    render(createElement(Preview, { text: "Intro\n\n- item\n\n  ~~~ Probe\n  A\n  ~~~\n" }));
    expect(screen.getByRole("figure", { name: "Probe code" })).toBeInTheDocument();
    expect(blockShown[0]).toBe(false);
  });

  it("loads no renderer for a note without its fence", () => {
    const load = vi.fn(() => new Promise<ComponentType<FencePluginProps>>(() => undefined));
    extraPlugins.push(fakePlugin({ renderer: { loaded: null, load } }));

    render(createElement(Preview, { text: "probe\n\n```js\nprobe\n```\n\n`probe`\n" }));
    expect(load).not.toHaveBeenCalled();
  });

  it("falls back to the code block plus an alert when the renderer fails to load", async () => {
    const load = deferred<ComponentType<FencePluginProps>>();
    extraPlugins.push(fakePlugin({ renderer: { loaded: null, load: () => load.promise } }));

    render(createElement(Preview, { text: "```probe\nA\n```\n" }));
    await act(async () => load.reject(new Error("offline")));
    expect(screen.getByRole("alert")).toHaveTextContent("Unable to load this probe block.");
    expect(screen.getByRole("figure", { name: "probe code" })).toHaveTextContent("A");
  });

  it("applies rewrite-own-fence proposals host-side and rejects stale ones", () => {
    const { Probe, last } = probe();
    extraPlugins.push(
      fakePlugin({
        capabilities: ["source", "rewrite-own-fence"],
        renderer: { loaded: Probe, load: async () => Probe },
      }),
    );
    const text = "\uFEFF# T\r\n\r\n```probe\r\nA\r\n```\r\n\r\n- [ ] task\r\n";
    const onRewriteNote = vi.fn();
    const { rerender } = render(createElement(Preview, { text, onRewriteNote }));

    expect(last().source).toBe("A\r\n");
    const firstRewrite = last().rewrite;
    expect(firstRewrite?.("B\r\n")).toBe(true);
    const afterFirst = "\uFEFF# T\r\n\r\n```probe\r\nB\r\n```\r\n\r\n- [ ] task\r\n";
    expect(onRewriteNote).toHaveBeenLastCalledWith(afterFirst);

    // A re-render with the same text must not forget the accepted rewrite.
    rerender(createElement(Preview, { text, onRewriteNote }));
    expect(firstRewrite?.("C\r\n")).toBe(false);
    expect(last().rewrite?.("C\r\n")).toBe(false);
    expect(onRewriteNote).toHaveBeenCalledTimes(1);

    rerender(createElement(Preview, { text: afterFirst, onRewriteNote }));
    expect(last().source).toBe("B\r\n");
    expect(last().rewrite?.("C\r\n")).toBe(true);
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      "\uFEFF# T\r\n\r\n```probe\r\nC\r\n```\r\n\r\n- [ ] task\r\n",
    );
  });

  it("offers no rewrite in read-only mode, without the capability, or for a nested fence", () => {
    const { Probe, last } = probe();
    const rewriter = fakePlugin({
      capabilities: ["source", "rewrite-own-fence"],
      renderer: { loaded: Probe, load: async () => Probe },
    });
    extraPlugins.push(rewriter);

    const { rerender } = render(createElement(Preview, { text: "```probe\nA\n```\n" }));
    expect(last().rewrite).toBeUndefined();
    expect(last().source).toBe("A");

    rerender(createElement(Preview, { text: "> ```probe\n> A\n> ```\n", onRewriteNote: vi.fn() }));
    expect(last().rewrite).toBeUndefined();
    expect(last().source).toBe("A");

    extraPlugins[0] = { ...rewriter, capabilities: ["source"] };
    rerender(createElement(Preview, { text: "```probe\nB\n```\n", onRewriteNote: vi.fn() }));
    expect(last().rewrite).toBeUndefined();
    expect(last().source).toBe("B");
  });
});

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ]) {
    if (existsSync(candidate) && /\.(?:ts|tsx)$/.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

function collectStaticValueImports(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const specifiers: string[] = [];
  const statementPattern =
    /^\s*(?:import|export)\s+([\s\S]*?)\s+from\s+["'](\.[^"']+)["']|^\s*import\s+["'](\.[^"']+)["']/gm;
  for (const match of source.matchAll(statementPattern)) {
    const bare = match[3];
    if (bare !== undefined) {
      specifiers.push(bare);
      continue;
    }
    const clause = match[1].trim();
    const specifier = match[2];
    if (/^type\b/.test(clause)) {
      continue;
    }
    if (clause.startsWith("{") && clause.endsWith("}")) {
      const members = clause
        .slice(1, -1)
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (members.length > 0 && members.every((part) => /^type\b/.test(part))) {
        continue;
      }
    }
    specifiers.push(specifier);
  }
  return specifiers;
}

describe("Entry bundle lazy-loading boundary (ADR 0006)", () => {
  it("does not statically import fence-plugin renderer modules from main.tsx", () => {
    const srcRoot = import.meta.dirname;
    const entry = path.join(srcRoot, "main.tsx");
    const visited = new Set<string>();
    const queue = [entry];

    while (queue.length > 0) {
      const current = queue.pop()!;
      if (visited.has(current)) {
        continue;
      }
      visited.add(current);
      for (const specifier of collectStaticValueImports(current)) {
        const resolved = resolveLocalModule(current, specifier);
        if (resolved !== null && !visited.has(resolved)) {
          queue.push(resolved);
        }
      }
    }

    const reachable = new Set(Array.from(visited, (file) => path.relative(srcRoot, file)));
    for (const lazyModulePath of [
      "components/UserPluginBlock.tsx",
      "components/fencePlugins.tsx",
      "components/QueryBlock.tsx",
      "components/KanbanBoard.tsx",
      "components/KanbanBlock.tsx",
      "components/MermaidBlock.tsx",
    ]) {
      expect(
        reachable.has(lazyModulePath),
        `${lazyModulePath} must not be eager from main.tsx`,
      ).toBe(false);
    }
  });
});
