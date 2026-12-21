/**
 * Locale-aware PDF currency, number, and date formatting tests (#849).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockText = vi.fn();
const mockAddPage = vi.fn();
const mockSave = vi.fn();
const autoTableCalls: Array<{ body: unknown[][] }> = [];

vi.mock("sonner", () => ({
  toast: { error: vi.fn() },
}));

vi.mock("jspdf", () => ({
  default: vi.fn().mockImplementation(() => ({
    setProperties: vi.fn(),
    setFontSize: vi.fn(),
    setTextColor: vi.fn(),
    setDrawColor: vi.fn(),
    line: vi.fn(),
    text: mockText,
    getNumberOfPages: vi.fn(() => 1),
    setPage: vi.fn(),
    addPage: mockAddPage,
    splitTextToSize: vi.fn((text: string) => [text]),
    save: mockSave,
    lastAutoTable: { finalY: 120 },
  })),
}));

vi.mock("jspdf-autotable", () => ({
  default: vi.fn().mockImplementation((_doc: unknown, opts: { body: unknown[][] }) => {
    autoTableCalls.push(opts);
  }),
}));

import {
  downloadAuditLogPDF,
  downloadBillAuditPDF,
  downloadDisputeLetterPDF,
  downloadMedicationPDF,
  downloadTransactionPDF,
} from "../pdf";
import { formatCurrency, formatDate, formatDateTime, formatNumber } from "../../i18n";
import type {
  BillAuditResult,
  DisputeLetter,
  PharmacyCompareResult,
  Transaction,
} from "../../lib/types";
import type { AuditLogEvent, SpendingData } from "../../components/types";

function getJoinedText(): string {
  return mockText.mock.calls.map((args) => String(args[0])).join("\n");
}

describe("PDF locale-aware currency & number formatting (#849)", () => {
  beforeEach(() => {
    autoTableCalls.length = 0;
    vi.clearAllMocks();
  });

  it("formats Bill Audit PDF currency and counts using locale in en and es", () => {
    const audit: BillAuditResult = {
      auditTimestamp: "2026-06-15T14:30:00Z",
      totalCharged: 1250.5,
      totalCorrect: 1000,
      totalOvercharge: 250.5,
      savingsPercent: 20,
      errorCount: 1,
      recommendation: "Dispute duplicate charge.",
      lineItems: [
        {
          description: "Comprehensive panel",
          cptCode: "80050",
          quantity: 2,
          chargedAmount: 1250.5,
          status: "overcharged",
          suggestedAmount: 1000,
          fairMarketRate: 1000,
          errorDescription: "Above fair market rate",
        },
      ],
    };

    downloadBillAuditPDF(audit, { locale: "en" });
    const enText = getJoinedText();
    const enBody = autoTableCalls[0].body;
    expect(enText).toContain(`Total Charged: ${formatCurrency(1250.5, "en")}`);
    expect(enText).toContain(`Overcharges Found: ${formatCurrency(250.5, "en")}`);
    expect(enText).toContain(`Corrected Amount: ${formatCurrency(1000, "en")}`);
    expect(enBody[0][3]).toBe(formatCurrency(1250.5, "en"));
    expect(enBody[0][5]).toBe(formatCurrency(1000, "en"));

    autoTableCalls.length = 0;
    vi.clearAllMocks();

    downloadBillAuditPDF(audit, { locale: "es" });
    const esText = getJoinedText();
    const esBody = autoTableCalls[0].body;
    expect(esText).toContain(`Total Charged: ${formatCurrency(1250.5, "es")}`);
    expect(esText).toContain(`Overcharges Found: ${formatCurrency(250.5, "es")}`);
    expect(esText).toContain(`Corrected Amount: ${formatCurrency(1000, "es")}`);
    expect(esBody[0][3]).toBe(formatCurrency(1250.5, "es"));
    expect(esBody[0][5]).toBe(formatCurrency(1000, "es"));
    expect(enText).not.toBe(esText);
  });

  it("formats Medication PDF currency and counts using locale in en and es", () => {
    const priceResults: PharmacyCompareResult[] = [
      {
        drug: "Lisinopril",
        prices: [
          { pharmacyName: "Costco", price: 12.5, distance: "2 mi", inStock: true },
        ],
        cheapest: { pharmacyName: "Costco", price: 12.5, distance: "2 mi", inStock: true },
        potentialSavings: 15,
        savingsPercent: 55,
      },
    ];

    downloadMedicationPDF({ priceResults }, { locale: "en" });
    const enText = getJoinedText();
    const enBody = autoTableCalls[0].body;
    expect(enText).toContain(formatCurrency(15, "en", 2));
    expect(enText).toContain(formatCurrency(180, "en", 2));
    expect(enBody[0][1]).toBe(formatCurrency(12.5, "en"));

    autoTableCalls.length = 0;
    vi.clearAllMocks();

    downloadMedicationPDF({ priceResults }, { locale: "es" });
    const esText = getJoinedText();
    const esBody = autoTableCalls[0].body;
    expect(esText).toContain(formatCurrency(15, "es", 2));
    expect(esText).toContain(formatCurrency(180, "es", 2));
    expect(esBody[0][1]).toBe(formatCurrency(12.5, "es"));
    expect(enText).not.toBe(esText);
  });

  it("formats Transaction PDF spending, sub-cent fees, and cost splits by locale", () => {
    const transactions: Transaction[] = [
      {
        id: "tx-1",
        timestamp: "2026-06-15T14:30:00Z",
        type: "api_fee",
        description: "x402 fee",
        amount: 0.0025,
        recipient: "Rosa",
        status: "completed",
        category: "fees",
      },
      {
        id: "tx-2",
        timestamp: "2026-06-15T15:00:00Z",
        type: "bill",
        description: "Lab bill",
        amount: 142.5,
        recipient: "Rosa",
        status: "completed",
        category: "bills",
      },
    ];
    const spending: SpendingData = {
      spending: {
        medications: 25,
        bills: 142.5,
        serviceFees: 0.0025,
        total: 167.5025,
      },
      policy: {
        dailyLimit: 200,
        monthlyLimit: 1000,
        autoApproveUnder: 50,
      },
    };
    const costSplits = [
      {
        id: "split-1",
        createdAt: "2026-06-15T14:30:00Z",
        description: "Prescription",
        totalAmount: 40,
        payerName: "Elena",
        shares: [{ caregiverId: "cg-2", caregiverName: "Carlos", amount: 20, status: "owed" as const }],
      },
    ];

    downloadTransactionPDF(transactions, spending, { locale: "en", costSplits });
    const enText = getJoinedText();
    const enTxBody = autoTableCalls[0].body;
    const enSplitBody = autoTableCalls[1].body;
    expect(enText).toContain(`Medications: ${formatCurrency(25, "en", 2)}`);
    expect(enText).toContain(`API Fees (x402): ${formatCurrency(0.0025, "en", 4)}`);
    expect(enTxBody[0][0]).toBe(formatDateTime("2026-06-15T14:30:00Z", "en"));
    expect(enTxBody[0][4]).toBe(formatCurrency(0.0025, "en", 4));
    expect(enTxBody[1][4]).toBe(formatCurrency(142.5, "en", 2));
    expect(enSplitBody[0][0]).toBe(formatDate("2026-06-15T14:30:00Z", "en"));
    expect(enSplitBody[0][2]).toBe(formatCurrency(40, "en", 2));
    expect(enSplitBody[0][5]).toBe(formatCurrency(20, "en", 2));

    autoTableCalls.length = 0;
    vi.clearAllMocks();

    downloadTransactionPDF(transactions, spending, { locale: "es", costSplits });
    const esText = getJoinedText();
    const esTxBody = autoTableCalls[0].body;
    const esSplitBody = autoTableCalls[1].body;
    expect(esText).toContain(`Medications: ${formatCurrency(25, "es", 2)}`);
    expect(esText).toContain(`API Fees (x402): ${formatCurrency(0.0025, "es", 4)}`);
    expect(esTxBody[0][0]).toBe(formatDateTime("2026-06-15T14:30:00Z", "es"));
    expect(esTxBody[0][4]).toBe(formatCurrency(0.0025, "es", 4));
    expect(esTxBody[1][4]).toBe(formatCurrency(142.5, "es", 2));
    expect(esSplitBody[0][0]).toBe(formatDate("2026-06-15T14:30:00Z", "es"));
    expect(esSplitBody[0][2]).toBe(formatCurrency(40, "es", 2));
    expect(esSplitBody[0][5]).toBe(formatCurrency(20, "es", 2));
    expect(enText).not.toBe(esText);
  });

  it("formats Dispute Letter and Audit Log PDFs using locale", () => {
    const letter: DisputeLetter = {
      billId: "bill-1",
      recipientName: "Rosa Garcia",
      facility: "General Hospital",
      totalOvercharge: 312.75,
      errorCount: 2,
      emailText: "Line 1",
      emailHtml: "<p>Line 1</p>",
      generatedAt: "2026-06-15T14:30:00Z",
    };

    downloadDisputeLetterPDF(letter, { locale: "es" });
    expect(getJoinedText()).toContain(`Overcharge: ${formatCurrency(312.75, "es", 2)}`);

    autoTableCalls.length = 0;
    vi.clearAllMocks();

    const events: AuditLogEvent[] = [
      {
        timestamp: "2026-06-15T14:30:00Z",
        event: "policy_updated",
        actor: "caregiver",
        details: { dailyLimit: 200 },
      },
    ];
    downloadAuditLogPDF(events, {
      locale: "es",
      from: "2026-06-01T00:00:00Z",
      to: "2026-06-15T00:00:00Z",
    });
    expect(getJoinedText()).toContain(
      `${formatNumber(1, "es")} events | ${formatDate("2026-06-01T00:00:00Z", "es")}`,
    );
    expect(autoTableCalls[0].body[0][0]).toBe(formatDateTime("2026-06-15T14:30:00Z", "es"));
  });
});
