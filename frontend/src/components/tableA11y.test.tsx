import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (f: string) => readFileSync(resolve(process.cwd(), "src/components", f), "utf8");

describe("responsive accessible tables (#1331)", () => {
  it("exposes scroll regions with keyboard access", () => {
    for (const f of ["EventTable.tsx", "OracleBondsTable.tsx"]) {
      const src = read(f);
      expect(src).toMatch(/role="region"/);
      expect(src).toMatch(/tabIndex=\{0\}/);
    }
  });
  it("uses sortable column headers with aria-sort and buttons", () => {
    const src = read("EventTable.tsx");
    expect(src).toMatch(/aria-sort/);
    expect(src).toMatch(/Sort by \$\{label\}/);
    expect(src).toMatch(/<th scope="col"/);
  });
  it("announces copy success via a polite live region", () => {
    const src = read("CopyButton.tsx");
    expect(src).toMatch(/role="status" aria-live="polite"/);
    expect(src).toContain("Copied to clipboard");
  });
});
