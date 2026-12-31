import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import api from "../utils/api";
import QuickAddPlayer from "./QuickAddPlayer";
import CheckboxList from "./CheckboxList";

vi.mock("../utils/api");
vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));

describe("QuickAddPlayer", () => {
  it("one tap on a group adds the player with that group and hands them back", async () => {
    api.post.mockResolvedValueOnce({ data: { player: { id: "u9", name: "Kiran", team_code: "KIRAN" }, password: "kiran@123", default_password: "kiran@123" } });
    const onAdded = vi.fn();
    render(<QuickAddPlayer initialName="Kiran" onAdded={onAdded} />);
    fireEvent.click(screen.getByRole("button", { name: "Classic" }));
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith({ id: "u9", name: "Kiran", team_code: "KIRAN" }));
    expect(api.post).toHaveBeenCalledWith("/admin/players", { name: "Kiran", auto_code: true, auction_category: "classic" });
    expect(screen.getByRole("status").textContent).toMatch(/Kiran added to Classic and ticked.*KIRAN.*kiran@123/);
    expect(screen.getByRole("button", { name: /Copy both/ })).toBeTruthy();
    const toast = (await import("react-hot-toast")).default;
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/login KIRAN · password kiran@123/), expect.anything());
  });

  it("can't add without a name", () => {
    render(<QuickAddPlayer initialName="" onAdded={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Classic" }).disabled).toBe(true);
  });
});

describe("CheckboxList renderNoMatch", () => {
  function Host() {
    const [sel, setSel] = useState(new Set());
    return <CheckboxList items={[{ id: "1", name: "Asha" }]} selected={sel} onChange={setSel}
      renderNoMatch={(q) => <button type="button">Add {q}</button>} />;
  }
  it("offers to add a typed name only when nobody matches", () => {
    render(<Host />);
    fireEvent.change(screen.getByLabelText("Filter names"), { target: { value: "As" } });
    expect(screen.queryByText(/^Add /)).toBeNull();
    fireEvent.change(screen.getByLabelText("Filter names"), { target: { value: "Kiran" } });
    expect(screen.getByText("Add Kiran")).toBeTruthy();
  });
});
