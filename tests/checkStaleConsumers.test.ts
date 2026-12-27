import { describe, expect, it } from "vitest";
// @ts-expect-error plain script without type declarations
import { classify } from "../scripts/check-stale-consumers.mjs";

const rev = "a".repeat(40);
const behind = (n: number | null) => () => n;

describe("classify", () => {
  it("is current when no shipped file changed since the stamp", () => {
    expect(classify(rev, behind(0))).toEqual({ state: "current", rev });
  });

  it("is stale with the number of shipped changes since the stamp", () => {
    expect(classify(rev, behind(3))).toEqual({ state: "stale", rev, behind: 3 });
  });

  it("reports a build made from an edited checkout", () => {
    expect(classify(`${rev}-dirty`, behind(0))).toEqual({ state: "dirty", rev });
    expect(classify(`${rev}-dirty`, behind(1)).state).toBe("stale");
  });

  it("does not guess about a revision this checkout lacks", () => {
    expect(classify(rev, behind(null)).state).toBe("unknown");
  });

  it("calls an unstamped site old only when it predates the shipped change", () => {
    expect(classify(null, behind(0), 1_000, 2_000)).toEqual({ state: "old" });
    expect(classify(null, behind(0), 3_000, 2_000)).toEqual({ state: "unstamped" });
    expect(classify(null, behind(0), NaN, 2_000)).toEqual({ state: "unstamped" });
  });

  it("never hands a malformed stamp to git", () => {
    const git = () => {
      throw new Error("must not be called");
    };
    expect(classify("--output=/tmp/x", git).state).toBe("unknown");
    expect(classify(null, git)).toEqual({ state: "unstamped" });
  });
});
