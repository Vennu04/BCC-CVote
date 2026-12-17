import { describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import SoldMoment from "./SoldMoment";

vi.mock("../../utils/auctionSounds", () => ({ playSold: vi.fn(), playUnsold: vi.fn(), vibrate: vi.fn() }));

const ev = (id, at = new Date().toISOString()) => ({ id, kind: "sold", player_name: "Bharath", to_name: "Ravi", to_team: "Royal Strikers", price: 9.5, at_iso: at });

describe("SoldMoment", () => {
  it("hides itself even when live updates keep arriving", () => {
    vi.useFakeTimers();
    const { rerender } = render(<SoldMoment event={ev("old", "2020-01-01T00:00:00Z")} />);
    expect(screen.queryByText("SOLD")).toBeNull(); // old sale on open: no replay
    rerender(<SoldMoment event={ev("e1")} />);
    expect(screen.getByText("SOLD")).toBeTruthy();
    // a new payload (same sale, new object) every second must not keep it open
    for (let i = 0; i < 5; i++) { act(() => { vi.advanceTimersByTime(1000); }); rerender(<SoldMoment event={ev("e1")} />); }
    expect(screen.queryByText("SOLD")).toBeNull();
    vi.useRealTimers();
  });
  it("can hide the price (TV with points hidden)", () => {
    render(<SoldMoment event={ev("e2")} hidePrice />);
    expect(screen.getByText(/to Royal Strikers/).textContent).not.toContain("9.5");
  });
});
