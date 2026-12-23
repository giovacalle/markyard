import { createHash } from "node:crypto";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, defineConfig, type Plugin } from "vite-plus";
import { sandboxPageHtml } from "./src/pluginSandboxPage";
import {
  buildServiceWorkerSource,
  collectPrecacheUrls,
  collectServiceWorkerHashInputs,
  SHELL_CACHE_PREFIX,
} from "./src/sw-source";

const SANDBOX_VERSION_ID = "virtual:plugin-sandbox-version";

function pluginSandboxPage(): Plugin {
  let isBuild = false;
  let runtimeCode: string | undefined;
  let hash = "dev";

  return {
    name: "markyard-plugin-sandbox",
    configResolved(config) {
      isBuild = config.command === "build" && !config.build.ssr;
    },
    resolveId(id) {
      return id === SANDBOX_VERSION_ID ? `\0${SANDBOX_VERSION_ID}` : undefined;
    },
    load(id) {
      return id === `\0${SANDBOX_VERSION_ID}`
        ? `export default ${JSON.stringify(hash)};`
        : undefined;
    },
    async buildStart() {
      if (!isBuild || runtimeCode !== undefined) {
        return;
      }
      const built = await build({
        configFile: false,
        publicDir: false,
        logLevel: "silent",
        build: {
          write: false,
          emptyOutDir: false,
          sourcemap: false,
          lib: {
            entry: resolve(import.meta.dirname, "src/pluginSandboxMain.ts"),
            name: "MarkyardPluginSandbox",
            formats: ["iife"],
            fileName: () => "plugin-sandbox.js",
          },
        },
      });
      const outputs = Array.isArray(built) ? built : [built];
      for (const out of outputs) {
        if (!("output" in out)) continue;
        for (const item of out.output) {
          if (item.type === "chunk") {
            runtimeCode = item.code;
            break;
          }
        }
        if (runtimeCode !== undefined) break;
      }
      if (runtimeCode === undefined) {
        throw new Error("Plugin sandbox build produced no runtime chunk.");
      }
      hash = createHash("sha256").update(runtimeCode).digest("hex").slice(0, 8);
    },
    generateBundle() {
      if (!isBuild || runtimeCode === undefined) {
        return;
      }
      const runtimeFileName = `assets/plugin-sandbox-${hash}.js`;
      this.emitFile({
        type: "asset",
        fileName: runtimeFileName,
        source: runtimeCode,
      });
      this.emitFile({
        type: "asset",
        fileName: "plugin-sandbox/index.html",
        source: sandboxPageHtml(`/${runtimeFileName}`),
      });
    },
  };
}

function pwaServiceWorker(): Plugin {
  return {
    name: "markyard-pwa-sw",
    apply: "build",
    generateBundle(_options, bundle) {
      const precacheUrls = collectPrecacheUrls(bundle);
      const hash = createHash("sha256");
      for (const part of collectServiceWorkerHashInputs(bundle, precacheUrls)) {
        hash.update(part);
      }

      const version = hash.digest("hex").slice(0, 12);
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: buildServiceWorkerSource(`${SHELL_CACHE_PREFIX}${version}`, precacheUrls),
      });
    },
  };
}

/** Tests of plain logic: no DOM, no IndexedDB, so they run in Node without `test-setup.ts`. */
const NODE_TESTS = [
  "src/attachmentRefs.test.ts",
  "src/attachmentResolver.test.ts",
  "src/attachmentTags.test.ts",
  "src/attachmentUsage.test.ts",
  "src/documentStats.test.ts",
  "src/editorCodeLanguages.test.ts",
  "src/fenceRewrite.test.ts",
  "src/folderPath.test.ts",
  "src/frontmatter.test.ts",
  "src/imageCache.test.ts",
  "src/kanban.test.ts",
  "src/linkIndex.test.ts",
  "src/markdownEditing.test.ts",
  "src/noteAttachments.test.ts",
  "src/platform.test.ts",
  "src/pluginCatalog.test.ts",
  "src/pluginProtocol.test.ts",
  "src/pluginSandboxPage.test.ts",
  "src/pluginSandboxTokens.test.ts",
  "src/queryBoardMove.test.ts",
  "src/queryBoard.test.ts",
  "src/queryEngineMemo.test.ts",
  "src/queryEngine.test.ts",
  "src/sw.test.ts",
  "src/tasks.test.ts",
  "src/taskToggle.test.ts",
  "src/templates.test.ts",
  "src/toolbarOverflow.test.ts",
  "src/wikilinks.test.ts",
];

export default defineConfig({
  plugins: [react(), tailwindcss(), pluginSandboxPage(), pwaServiceWorker()],
  build: {
    // Keep every asset (including small KaTeX woff2 fonts) as a `'self'` file URL under `default-src 'self'`.
    assetsInlineLimit: 0,
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Libraries of the first load get their own files, so an app change leaves their
          // names, and the copies browsers already hold, as they are.
          groups: [
            {
              name: "react",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 2,
            },
            { name: "data", test: /node_modules[\\/](@tanstack|dexie)[\\/]/, priority: 2 },
            // Every chunk with an import() needs it, Mermaid's own included.
            { name: "preload-helper", test: /preload-helper/, priority: 2 },
            {
              name: "ui-sdk",
              test: /node_modules[\\/]@ui-sdk[\\/]/,
              tags: ["$initial"],
              priority: 1,
            },
            // The rest of the first load as one file, not one per set of lazy views sharing it.
            { name: "app", tags: ["$initial"] },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": "http://localhost:8787",
    },
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: { name: "node", environment: "node", include: NODE_TESTS },
      },
      {
        extends: true,
        test: {
          name: "jsdom",
          environment: "jsdom",
          setupFiles: ["./src/test-setup.ts"],
          include: ["src/**/*.test.{ts,tsx}"],
          exclude: NODE_TESTS,
        },
      },
    ],
  },
});
