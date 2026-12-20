import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, act, renderHook } from "@testing-library/react";
import { getRecipientInitials } from "../lib/recipient-initials";
import { useCopyToClipboard } from "../hooks/use-copy-to-clipboard";
import { DashboardFooter } from "../components/dashboard-footer";
import * as clipboard from "../lib/clipboard";

describe("CareGuard #851, #853, #856", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("returns fallback '?' for empty or whitespace recipient names (#851)", () => {
    expect(getRecipientInitials("")).toBe("?");
    expect(getRecipientInitials("   ")).toBe("?");
    expect(getRecipientInitials(null)).toBe("?");
    expect(getRecipientInitials("Rosa Garcia")).toBe("RG");
  });

  it("manages copiedId, 2s reset, and fallback toast via useCopyToClipboard (#853)", async () => {
    vi.useFakeTimers();
    vi.spyOn(clipboard, "copyText")
      .mockResolvedValueOnce("ok")
      .mockResolvedValueOnce("error");

    const { result } = renderHook(() => useCopyToClipboard());

    await act(async () => {
      await result.current.handleCopy("GABC", "wallet-address");
    });
    expect(result.current.copiedId).toBe("wallet-address");

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current.copiedId).toBeNull();

    await act(async () => {
      await result.current.handleCopy("GXYZ", "settings-wallet");
    });
    expect(result.current.toastMsg).toBe("Couldn't copy. Press Ctrl+C.");
    expect(result.current.toastFallback).toBe("GXYZ");
  });

  it("derives footer year dynamically from system clock (#856)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2029-05-01T12:00:00Z"));
    render(<DashboardFooter />);
    expect(screen.getByText(/CareGuard Agent 2029/)).toBeInTheDocument();
  });
});
