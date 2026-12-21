import { createHash } from "node:crypto";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, defineConfig, type Plugin } from "vite-plus";
import { sandboxPageHtml } from "./src/pluginSandboxPage";
import { buildServiceWorkerSource, collectPrecacheUrls, SHELL_CACHE_PREFIX } from "./src/sw-source";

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
      const hash = createHash("sha256");
      for (const fileName of Object.keys(bundle).sort()) {
        if (fileName === "_headers" || fileName === "sw.js" || fileName.endsWith(".map")) {
          continue;
        }
        const item = bundle[fileName];
        hash.update(fileName);
        if (item.type === "chunk") {
          hash.update(item.code);
        } else {
          hash.update(item.source);
        }
      }

      const precacheUrls = collectPrecacheUrls(bundle);
      hash.update(buildServiceWorkerSource("", precacheUrls));
      const version = hash.digest("hex").slice(0, 12);
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: buildServiceWorkerSource(`${SHELL_CACHE_PREFIX}${version}`, precacheUrls),
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), pluginSandboxPage(), pwaServiceWorker()],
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
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
