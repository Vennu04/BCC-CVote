import { describe, expect, it } from "vitest";
import { parseFrame } from "./liveStream";

describe("parseFrame", () => {
  it("reads the event name and data", () => {
    expect(parseFrame('event: auction\ndata: {"id":"a1"}')).toEqual({ event: "auction", data: '{"id":"a1"}' });
  });
  it("ignores heartbeats and retry-only frames", () => {
    expect(parseFrame(": ping")).toBeNull();
    expect(parseFrame("retry: 3000")).toBeNull();
  });
  it("joins multi-line data", () => {
    expect(parseFrame("data: a\ndata: b").data).toBe("a\nb");
  });
});
