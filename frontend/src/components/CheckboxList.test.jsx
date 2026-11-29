import { describe, it, expect } from "vitest";
import { useState } from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import CheckboxList from "./CheckboxList";

const items = ["Asha", "Bala", "Chitra"].map((name, i) => ({ id: `${i}`, name }));
function Host() {
  const [sel, setSel] = useState(new Set());
  return <CheckboxList items={items} selected={sel} onChange={setSel} countLabel="present" />;
}

describe("CheckboxList", () => {
  it("keeps ticks while filtering, and counts everyone", () => {
    render(<Host />);
    fireEvent.click(screen.getByLabelText(/Asha/));
    fireEvent.change(screen.getByLabelText("Filter names"), { target: { value: "ba" } });
    expect(screen.queryByLabelText(/Asha/)).toBeNull();
    fireEvent.click(screen.getByText("Select shown"));
    expect(screen.getByText("2 / 3 present")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Filter names"), { target: { value: "" } });
    expect(screen.getByLabelText(/Asha/).checked).toBe(true);
    expect(screen.getByLabelText(/Chitra/).checked).toBe(false);
  });
  it("select all and clear all", () => {
    render(<Host />);
    fireEvent.click(screen.getByText("Select all"));
    expect(screen.getByText("3 / 3 present")).toBeTruthy();
    fireEvent.click(screen.getByText("Clear all"));
    expect(screen.getByText("0 / 3 present")).toBeTruthy();
  });
});
