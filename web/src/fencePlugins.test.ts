import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { EditorView } from "@codemirror/view";
import { act, render, screen } from "@testing-library/react";
import { type ComponentProps, type ComponentType, createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import { EditorFenceHost } from "./components/EditorFenceHost";
import {
  type FencePlugin,
  type FencePluginProps,
  FENCE_PLUGINS,
  resolveFencePlugin,
} from "./components/fencePlugins";
import type { FenceWidgetSlot } from "./fencePreviews";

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

describe("EditorFenceHost", () => {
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

  /** A widget slot for a `probe` fence; `body` is null for a fence that cannot be spliced. */
  function slot(source: string, body: string | null = source): FenceWidgetSlot {
    return {
      key: 1,
      dom: document.createElement("div"),
      language: "probe",
      source,
      body,
      mode: "collapsed",
      ordinal: 1,
    };
  }

  function host(props: ComponentProps<typeof EditorFenceHost>) {
    return createElement(EditorFenceHost, props);
  }

  it("shows the code block while a lazy renderer loads, then renders the plugin", async () => {
    const { Probe } = probe();
    const load = deferred<ComponentType<FencePluginProps>>();
    const plugin = fakePlugin({ renderer: { loaded: null, load: () => load.promise } });

    const { container } = render(host({ slot: slot("A"), plugin }));
    expect(container.querySelector("pre.cm-fence-fallback")).toHaveTextContent("A");

    await act(async () => load.resolve(Probe));
    expect(screen.getByRole("status", { name: "probe" })).toHaveTextContent("A");
    expect(container.querySelector("pre.cm-fence-fallback")).toBeNull();
  });

  it("falls back to the code block plus an alert when the renderer fails to load", async () => {
    const load = deferred<ComponentType<FencePluginProps>>();
    const plugin = fakePlugin({ renderer: { loaded: null, load: () => load.promise } });

    const { container } = render(host({ slot: slot("A"), plugin }));
    await act(async () => load.reject(new Error("offline")));
    expect(screen.getByRole("alert")).toHaveTextContent("Unable to load this probe block.");
    expect(container.querySelector("pre.cm-fence-fallback")).toHaveTextContent("A");
  });

  it("offers a rewrite of the raw body only to an editable, spliceable rewrite-own-fence plugin", () => {
    const { Probe, last } = probe();
    const rewriter = fakePlugin({
      capabilities: ["source", "rewrite-own-fence"],
      renderer: { loaded: Probe, load: async () => Probe },
    });
    const view = new EditorView({ doc: "```probe\r\nA\r\n```\r\n" });

    const { rerender } = render(host({ slot: slot("A", "A\r\n"), plugin: rewriter, view }));
    expect(last().rewrite).toBeTypeOf("function");
    expect(last().source).toBe("A\r\n");

    // Read-only lock.
    rerender(host({ slot: slot("A", "A\r\n"), plugin: rewriter, view, readOnly: true }));
    expect(last().rewrite).toBeUndefined();
    expect(last().source).toBe("A");

    // A nested fence (no spliceable body).
    rerender(host({ slot: slot("A", null), plugin: rewriter, view }));
    expect(last().rewrite).toBeUndefined();
    expect(last().source).toBe("A");

    // Without the capability.
    rerender(
      host({ slot: slot("B", "B\n"), plugin: { ...rewriter, capabilities: ["source"] }, view }),
    );
    expect(last().rewrite).toBeUndefined();
    expect(last().source).toBe("B");
    view.destroy();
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
