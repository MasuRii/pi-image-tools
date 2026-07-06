import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Editor } from "@earendil-works/pi-tui";

const EXTENSION_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TEST_DIST_DIR = join(EXTENSION_ROOT, ".test-atomic-dist");
const TSCONFIG_PATH = join(TEST_DIST_DIR, "tsconfig.test.json");
const NPX_COMMAND = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "npx";
const IMAGE_MARKER = "[󰈟 Image Attached]";

function compileTestModules() {
  rmSync(TEST_DIST_DIR, { recursive: true, force: true });
  mkdirSync(TEST_DIST_DIR, { recursive: true });
  writeFileSync(
    TSCONFIG_PATH,
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          noEmit: false,
          noCheck: true,
          outDir: TEST_DIST_DIR,
          rootDir: EXTENSION_ROOT,
          skipLibCheck: true,
        },
        include: ["../src/atomic-image-delete.ts"],
        exclude: ["../node_modules", "../.test-atomic-dist", "../test"],
      },
      null,
      2,
    )}\n`,
    "utf-8",
  );

  const commandArgs =
    process.platform === "win32"
      ? ["/d", "/s", "/c", `npx --yes -p typescript@5.7.3 tsc -p ${TSCONFIG_PATH}`]
      : ["--yes", "-p", "typescript@5.7.3", "tsc", "-p", TSCONFIG_PATH];

  execFileSync(NPX_COMMAND, commandArgs, {
    cwd: EXTENSION_ROOT,
    stdio: "pipe",
  });
}

function createEditor() {
  return new Editor(
    { requestRender() {}, terminal: { rows: 24, cols: 80 } },
    { borderColor: (value) => value, selectList: {} },
  );
}

compileTestModules();
const { installAtomicImageDeletePatch } = await import(
  pathToFileURL(join(TEST_DIST_DIR, "src", "atomic-image-delete.js")).href
);

test.after(() => {
  rmSync(TEST_DIST_DIR, { recursive: true, force: true });
});

test("backspace removes the full image marker", () => {
  installAtomicImageDeletePatch();

  const editor = createEditor();
  editor.setText(`${IMAGE_MARKER}keep`);
  editor.setCursorCol(IMAGE_MARKER.length);
  editor.handleBackspace();

  assert.equal(editor.getText(), "keep");
});

test("forward delete removes the full image marker", () => {
  installAtomicImageDeletePatch();

  const editor = createEditor();
  editor.setText(`${IMAGE_MARKER}keep`);
  editor.setCursorCol(0);
  editor.handleForwardDelete();

  assert.equal(editor.getText(), "keep");
});
