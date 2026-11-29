import { describe, it, expect } from "vitest";
import { groupLabel, isStage } from "./groupLabel";

describe("groupLabel", () => {
  it("tells groups from knockout stages", () => {
    expect([groupLabel("A"), groupLabel("NORTH 1"), groupLabel("Semi-final"), groupLabel("Super 8"), groupLabel(null)])
      .toEqual(["Group A", "Group NORTH 1", "Semi-final", "Super 8", "No group"]);
    expect([isStage("A"), isStage("Final"), isStage(null)]).toEqual([false, true, false]);
  });
});
