import { describe, expect, it } from "vitest";
import { chainAutosave } from "./autosave-chain";

describe("chainAutosave", () => {
  it("starts the next save only after the previous one settled, in order", async () => {
    const log: string[] = [];
    let finishA!: () => void;
    const a = chainAutosave(null, () => new Promise<void>((r) => { log.push("A start"); finishA = () => { log.push("A end"); r(); }; }));
    const b = chainAutosave(a.tail, async () => { log.push("B start"); });
    await Promise.resolve();
    expect(log).toEqual(["A start"]);
    finishA();
    await b.result;
    expect(log).toEqual(["A start", "A end", "B start"]);
  });

  it("still runs the next save when the previous one failed, and the tail never rejects", async () => {
    const a = chainAutosave(null, () => Promise.reject(new Error("boom")));
    const b = chainAutosave(a.tail, async () => "ok");
    await expect(b.result).resolves.toBe("ok");
    await expect(a.tail).resolves.toBeUndefined();
    await expect(a.result).rejects.toThrow("boom");
  });
});
