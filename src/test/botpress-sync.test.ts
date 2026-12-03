import { describe, expect, it } from "vitest";
import { cancelRequestId, isApprovalReply, isTicketDraft, parseTicketEvent, parseTicketFromBotText, RecentTicketEventDeduper, ticketFromDraft } from "@/lib/botpress-sync";
import { SAMPLE_TICKETS } from "@/lib/fixmyline";
import { parseTicketSnapshot, serializeTicketSnapshot } from "@/lib/app-state";

describe("botpress ticket sync", () => {
  it("reads a created ticket event", () => {
    expect(parseTicketEvent({ type: "ticket_created", ticketId: "tkt-4321", summary: "Lag", status: "Escalated to Support" }))
      .toEqual({ type: "created", ticketId: "TKT-4321", summary: "Lag", status: "Escalated to Support" });
  });
  it("reads a cancelled ticket event inside a payload", () => {
    expect(parseTicketEvent({ payload: { type: "ticket_cancelled", ticketId: "TKT-4321" } }))
      .toEqual({ type: "cancelled", ticketId: "TKT-4321" });
  });
  it("detects cancellation in agent text", () => {
    expect(parseTicketFromBotText("Your ticket TKT-5137 has been cancelled.")).toEqual({ type: "cancelled", ticketId: "TKT-5137" });
  });
  it("detects creation in agent text", () => {
    expect(parseTicketFromBotText("Ticket TKT-2001 created.\nIssue: Connection freezing")?.type).toBe("created");
  });
  it("detects an approval confirmation without an ID", () => {
    expect(parseTicketFromBotText("Your approval is recorded and the case was forwarded to Company Operations.")).toEqual({
      type: "created",
      summary: "Support ticket logged by the AI agent.",
      status: "Forwarded to Operations",
    });
  });
  it("detects tickets filed directly in My Requests", () => {
    expect(parseTicketFromBotText("TKT-8899 was logged directly under My Requests.")).toEqual({
      type: "created",
      ticketId: "TKT-8899",
      summary: "Support ticket logged by the AI agent.",
      status: "Under Review",
    });
  });
  it("uses the pending ticket ID when a cancellation confirmation omits it", () => {
    expect(parseTicketFromBotText("Your ticket has been cancelled.", "TKT-5137")).toEqual({
      type: "cancelled",
      ticketId: "TKT-5137",
    });
  });
  it("deduplicates repeated provider messages by ticket ID and recent text", () => {
    const deduper = new RecentTicketEventDeduper(5_000);
    const event = { type: "created", ticketId: "TKT-4321", summary: "Lag", status: "Under Review" as const };
    expect(deduper.shouldAccept(event, "Ticket TKT-4321 created", 1_000)).toBe(true);
    expect(deduper.shouldAccept(event, "Ticket TKT-4321 created", 1_001)).toBe(false);
    expect(deduper.shouldAccept(event, "Ticket TKT-4321 created", 6_001)).toBe(true);
  });
  it("round-trips the local ticket snapshot", () => {
    const serialized = serializeTicketSnapshot(SAMPLE_TICKETS);
    expect(parseTicketSnapshot(serialized)).toEqual(SAMPLE_TICKETS);
    expect(parseTicketSnapshot("invalid-json")).toBeNull();
  });
  it("finds the ticket the user wants to cancel", () => {
    expect(cancelRequestId("please cancel ticket tkt-5137")).toBe("TKT-5137");
    expect(cancelRequestId("cancel")).toBeNull();
  });
  it("recognises a draft and a yes approval", () => {
    expect(isTicketDraft("Ticket Draft Ready for Review\n- Summary: Line down\nCreate this ticket now? (yes/no)")).toBe(true);
    expect(isApprovalReply("yes please")).toBe(true);
    expect(isApprovalReply("no")).toBe(false);
  });
  it("builds a ticket from an approved draft without an ID", () => {
    expect(ticketFromDraft("Ticket Draft\n- Summary: Router offline\nForwarded to operations")).toEqual({
      type: "created", summary: "Router offline", status: "Forwarded to Operations",
    });
    expect(ticketFromDraft("Ticket Draft\nSummary: Slow speed").status).toBe("Pending Review");
  });
});
