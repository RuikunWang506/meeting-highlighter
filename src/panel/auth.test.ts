import { describe, expect, it } from "vitest";
import { ownerHeaders, readPanelAuth } from "./auth.js";

function memoryStore() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

describe("panel auth", () => {
  it("takes the owner token from #o=, stores it and removes it from the address", () => {
    const store = memoryStore();
    const replaced: string[] = [];
    const auth = readPanelAuth(
      "m1",
      { hash: "#o=OWNER", search: "", pathname: "/m/m1" },
      store,
      (u) => replaced.push(u),
    );
    expect(auth).toEqual({ role: "owner", token: "OWNER" });
    expect(replaced).toEqual(["/m/m1"]);
    // Later visits (no fragment) still know the owner.
    expect(readPanelAuth("m1", { hash: "", search: "", pathname: "/m/m1" }, store)).toEqual({
      role: "owner",
      token: "OWNER",
    });
  });

  it("uses the guest token from ?g= when this browser isn't the owner's", () => {
    expect(
      readPanelAuth("m1", { hash: "", search: "?g=GUEST", pathname: "/m/m1" }, memoryStore()),
    ).toEqual({
      role: "guest",
      token: "GUEST",
    });
  });

  it("has no key for an old ?t= link", () => {
    expect(
      readPanelAuth("m1", { hash: "", search: "?t=OLD", pathname: "/m/m1" }, memoryStore()),
    ).toBeNull();
  });

  it("sends the owner token in a header, never in the URL", () => {
    expect(ownerHeaders("X")).toEqual({ "content-type": "application/json", "x-owner-token": "X" });
  });
});
