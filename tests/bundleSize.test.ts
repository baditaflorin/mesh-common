/**
 * An app that uses one small thing must get that thing, not the whole library.
 * Guards the saving that "sideEffects" in package.json gives every app.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** What a build of `import { <name> } from "mesh-common"` pulls in. */
async function pulledInBy(name: string): Promise<{ files: string[]; packages: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "mesh-bundle-"));
  const entry = join(dir, "app.ts");
  writeFileSync(entry, `export { ${name} } from ${JSON.stringify(join(root, "src/index.ts"))};`);
  const result = await build({
    configFile: false,
    logLevel: "silent",
    root,
    build: {
      write: false,
      minify: false,
      lib: { entry, formats: ["es"] },
      // Packages stay outside, so the list does not move with their versions.
      rollupOptions: { external: (id) => /^[@a-z]/i.test(id) },
    },
  }).finally(() => rmSync(dir, { recursive: true, force: true }));
  const [output] = Array.isArray(result) ? result : [result];
  const chunks = "output" in output ? output.output.filter((o) => o.type === "chunk") : [];
  return {
    files: chunks
      .flatMap((c) => c.moduleIds)
      .filter((id) => id.startsWith(root))
      .map((id) => relative(root, id))
      .sort(),
    packages: [...new Set(chunks.flatMap((c) => c.imports))].sort(),
  };
}

describe("an app pays only for what it uses", () => {
  it("gets the room code and nothing else for useYRoom", async () => {
    const { files, packages } = await pulledInBy("useYRoom");
    expect(files).toContain("src/useYRoom.ts");
    expect(files.filter((f) => f.endsWith(".tsx"))).toEqual([]);
    expect(files.length).toBeLessThanOrEqual(8); // 4 today
    for (const heavy of ["jsqr", "marked", "sonner", "zod", "@radix-ui"]) {
      expect(packages.filter((p) => p.startsWith(heavy))).toEqual([]);
    }
  });

  it("still gets the QR reader when it uses the QR screen", async () => {
    const { files, packages } = await pulledInBy("QRExchange");
    expect(files).toContain("src/QRExchange.tsx");
    expect(packages).toContain("jsqr");
  });
});
