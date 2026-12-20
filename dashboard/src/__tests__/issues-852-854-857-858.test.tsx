import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, renderHook } from "@testing-library/react";
import en from "../../messages/en.json";
import es from "../../messages/es.json";
import { OverviewTab } from "../components/tabs/overview-tab";
import { DashboardHeader } from "../components/dashboard-header";
import { useAgentState } from "../hooks/use-agent-state";

describe("CareGuard #854, #858, #857, #852", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows elapsed-time progress bar and counter during agent task run (#854)", () => {
    vi.useFakeTimers();
    const onCancel = vi.fn();

    render(
      <OverviewTab
        spending={null}
        agentResult={null}
        loading={true}
        activeTask="pharmacy"
        onRunTask={vi.fn()}
        onCancelTask={onCancel}
        locale="en"
      />,
    );

    expect(screen.getByText("(0s / 90s)")).toBeInTheDocument();
    const bar = screen.getByRole("progressbar", { name: "Agent task elapsed time" });
    expect(bar).toHaveAttribute("aria-valuenow", "0");

    act(() => {
      vi.advanceTimersByTime(3000);
    });

    expect(screen.getByText("(3s / 90s)")).toBeInTheDocument();
    expect(bar).toHaveAttribute("aria-valuenow", "3");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("supports dynamic {network} interpolation in wallet.description (#858)", () => {
    expect(en.wallet.description).toContain("{network}");
    expect(es.wallet.description).toContain("{network}");
    expect(en.wallet.description.replace("{network}", "Stellar Mainnet")).toContain(
      "Stellar Mainnet",
    );
    expect(es.wallet.description.replace("{network}", "Stellar Testnet")).toContain(
      "Stellar Testnet",
    );
  });

  it("includes complete approvals namespace in en.json and es.json (#857)", () => {
    for (const key of [
      "pending",
      "noPending",
      "approve",
      "cancel",
      "approveException",
      "denyException",
      "howItWorksTitle",
      "howItWorksBody",
    ] as const) {
      expect(en.approvals[key]).toBeTruthy();
      expect(es.approvals[key]).toBeTruthy();
    }
  });

  it("surfaces auditError in DashboardHeader when /agent/audit fails (#852)", () => {
    render(
      <DashboardHeader
        agentConnected={true}
        recipient={{ name: "Rosa Garcia", age: 78, facility: "General Hospital" }}
        recipientInitials="RG"
        auditError="Audit log returned 503"
      />,
    );
    expect(screen.getByText(/Data issue/i)).toBeInTheDocument();
  });
});
