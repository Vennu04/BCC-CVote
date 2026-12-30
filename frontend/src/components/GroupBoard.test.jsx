import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import GroupBoard from "./GroupBoard";

const P = (id, name, group, home = group) => ({ id, name, group, home });
const players = [P("1", "Asha", "power"), P("2", "Bala", "power"), P("3", "Chitra", "power"), P("4", "Dev", "classic")];
const setup = (props = {}) => { const onMove = vi.fn(), onExtra = vi.fn(); render(<GroupBoard players={players} onMove={onMove} onExtra={onExtra} extra={[["sit_out", "Sits out"]]} {...props} />); return { onMove, onExtra }; };

describe("GroupBoard", () => {
  it("changes one player from the dropdown on their row", () => {
    const { onMove } = setup();
    fireEvent.change(screen.getByLabelText("Group for Asha"), { target: { value: "classic" } });
    expect(onMove).toHaveBeenCalledWith(["1"], "classic", false);
  });
  it("changes several together and says what the group becomes", () => {
    const { onMove } = setup();
    fireEvent.click(screen.getByLabelText("Asha"));
    fireEvent.click(screen.getByLabelText("Bala"));
    expect(screen.getByText("Classic (becomes 3, odd)")).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/usual group/));
    fireEvent.change(screen.getByLabelText("Change ticked players to"), { target: { value: "classic" } });
    expect(onMove).toHaveBeenCalledWith(["1", "2"], "classic", true);
    expect(screen.queryByText("2 ticked")).toBeNull();
    fireEvent.change(screen.getByLabelText("Group for Dev"), { target: { value: "power" } });
    expect(onMove).toHaveBeenLastCalledWith(["4"], "power", false); // "usual" doesn't stick
  });
  it("offers the other actions, and nothing when locked", () => {
    const { onExtra } = setup();
    fireEvent.change(screen.getByLabelText("Group for Dev"), { target: { value: "sit_out" } });
    expect(onExtra).toHaveBeenCalledWith(["4"], "sit_out");
  });
  it("is read-only when disabled", () => {
    setup({ disabled: true });
    expect(screen.getByLabelText("Group for Dev").disabled).toBe(true);
    expect(screen.queryByText("Tick all")).toBeNull();
  });
  it("folds even groups and opens odd ones", () => {
    const even = [P("1", "Asha", "power"), P("2", "Bala", "power"), P("3", "Dev", "classic")];
    render(<GroupBoard players={even} onMove={vi.fn()} onExtra={vi.fn()} />);
    expect(screen.queryByLabelText("Group for Asha")).toBeNull(); // Power has 2: folded
    expect(screen.getByLabelText("Group for Dev")).toBeTruthy(); // Classic has 1: open
    fireEvent.click(screen.getByRole("button", { name: /Power All-rounders · 2/ }));
    expect(screen.getByLabelText("Group for Asha")).toBeTruthy();
  });
  it("the row dropdown says Move and leaves out the group they're already in", () => {
    setup();
    const select = screen.getByLabelText("Group for Dev");
    expect(select.value).toBe("");
    expect(select.options[0].text).toBe("Move…");
    expect([...select.options].map((o) => o.value)).not.toContain("classic");
  });
});
