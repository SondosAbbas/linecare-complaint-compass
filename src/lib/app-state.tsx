import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  SAMPLE_ACTIVITY,
  SAMPLE_TICKETS,
  SCENARIOS,
  complaintFor,
  newTicketId,
  type Activity,
  type LineState,
  type Scenario,
  type ScenarioId,
  type Ticket,
  type TicketStatus,
  type DemoProfileId,
} from "./fixmyline";
import { DEMO_PROFILES, diagnoseByPriority } from "./diagnosticsEngine";

interface AppState {
  scenario: Scenario;
  line: LineState;
  tickets: Ticket[];
  activity: Activity[];
  /** Suggested complaint text for the current line data. */
  complaintDraft: [string, string];
  setScenario: (id: ScenarioId) => void;
  /** Active demo subscriber, or null when a simulator scenario is active. */
  profileId: DemoProfileId | null;
  setProfile: (id: DemoProfileId) => void;
  /** Saves a ticket to My Requests & Fixes and returns its ID. */
  logComplaint: (summary: [string, string], opts?: { id?: string; status?: TicketStatus }) => string;
  /** Removes a cancelled ticket from My Requests. Returns false when it was not listed. */
  cancelTicket: (id: string) => boolean;
  /** Replaces a locally assigned ticket ID with the one the agent issued. */
  renameTicket: (fromId: string, toId: string) => void;
}

const Ctx = createContext<AppState | null>(null);

const stamp = () =>
  new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date());

const TICKETS_STORAGE_KEY = "fixmyline:tickets:v1";

function isTicketStatus(value: unknown): value is TicketStatus {
  return (
    value === "Under Review" ||
    value === "Escalated to Support" ||
    value === "Pending Review" ||
    value === "Forwarded to Operations" ||
    value === "Resolved"
  );
}

function isStoredTicket(value: unknown): value is Ticket {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const summary = record["summary"];
  const subscriber = record["subscriber"];
  const validSubscriber =
    subscriber === undefined ||
    (subscriber !== null && typeof subscriber === "object" && !Array.isArray(subscriber) &&
      typeof (subscriber as Record<string, unknown>)["name"] === "string" &&
      typeof (subscriber as Record<string, unknown>)["id"] === "string");

  return (
    typeof record["id"] === "string" &&
    typeof record["date"] === "string" &&
    isTicketStatus(record["status"]) &&
    Array.isArray(summary) &&
    summary.length === 2 &&
    typeof summary[0] === "string" &&
    typeof summary[1] === "string" &&
    validSubscriber
  );
}

export function parseTicketSnapshot(raw: string | null): Ticket[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isStoredTicket) : null;
  } catch {
    return null;
  }
}

export function serializeTicketSnapshot(tickets: Ticket[]): string {
  return JSON.stringify(tickets);
}

function persistTicketSnapshot(tickets: Ticket[]) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TICKETS_STORAGE_KEY, serializeTicketSnapshot(tickets));
  } catch {
    // Keep the live session usable when browser storage is unavailable or full.
  }
}

export function AppStateProvider({ children }: { children: ReactNode }) {
  const [scenarioId, setScenarioId] = useState<ScenarioId>("offline");
  const [tickets, setTickets] = useState<Ticket[]>(SAMPLE_TICKETS);
  const [activity, setActivity] = useState<Activity[]>(SAMPLE_ACTIVITY);
  const [profileId, setProfileId] = useState<DemoProfileId | null>(null);
  const counter = useRef(SAMPLE_ACTIVITY.length);

  const scenario = profileId ? DEMO_PROFILES[profileId] : SCENARIOS[scenarioId];
  const complaint = useMemo(() => {
    const c = complaintFor(scenario.state);
    return profileId ? { ...c, summary: diagnoseByPriority(scenario.state).draft } : c;
  }, [scenario, profileId]);

  const setScenario = useCallback((id: ScenarioId) => {
    setProfileId(null);
    setScenarioId(id);
  }, []);
  const setProfile = useCallback((id: DemoProfileId) => setProfileId(id), []);

  const ticketsRef = useRef(tickets);
  ticketsRef.current = tickets;

  useEffect(() => {
    const cachedTickets = parseTicketSnapshot(window.localStorage.getItem(TICKETS_STORAGE_KEY));
    if (cachedTickets === null) {
      persistTicketSnapshot(ticketsRef.current);
      return;
    }
    ticketsRef.current = cachedTickets;
    setTickets(cachedTickets);
  }, []);

  const logComplaint = useCallback(
    (summary: [string, string], opts?: { id?: string; status?: TicketStatus }) => {
      const existing = ticketsRef.current.map((t) => t.id);
      const ticketId = opts?.id ?? newTicketId(existing);
      if (existing.includes(ticketId)) return ticketId;
      const date = stamp();
      const sub = scenario.state.subscriber;
      const ticket: Ticket = {
        id: ticketId,
        date,
        status: opts?.status ?? complaint.status,
        summary,
        subscriber: { name: sub.name, id: sub.id },
      };
      const nextTickets = [ticket, ...ticketsRef.current];
      ticketsRef.current = nextTickets;
      persistTicketSnapshot(nextTickets);
      setTickets(nextTickets);
      setActivity((a) => [
        { id: `a${++counter.current}`, date, text: `Confirmed support ticket submission (${ticketId})`, kind: "ticket" },
        ...a,
      ]);
      return ticketId;
    },
    [scenario, complaint],
  );

  const cancelTicket = useCallback((id: string) => {
    if (!ticketsRef.current.some((t) => t.id === id)) return false;
    const nextTickets = ticketsRef.current.filter((t) => t.id !== id);
    ticketsRef.current = nextTickets;
    persistTicketSnapshot(nextTickets);
    setTickets(nextTickets);
    setActivity((a) => [
      { id: `a${++counter.current}`, date: stamp(), text: `Cancelled support ticket (${id})`, kind: "ticket" },
      ...a,
    ]);
    return true;
  }, []);

  const renameTicket = useCallback((fromId: string, toId: string) => {
    if (fromId === toId || ticketsRef.current.some((t) => t.id === toId)) return;
    const swap = (list: Ticket[]) => list.map((t) => (t.id === fromId ? { ...t, id: toId } : t));
    const nextTickets = swap(ticketsRef.current);
    ticketsRef.current = nextTickets;
    persistTicketSnapshot(nextTickets);
    setTickets(nextTickets);
  }, []);

  const value = useMemo<AppState>(
    () => ({
      scenario,
      line: scenario.state,
      tickets,
      activity,
      complaintDraft: complaint.summary,
      setScenario,
      profileId,
      setProfile,
      logComplaint,
      cancelTicket,
      renameTicket,
    }),
    [scenario, tickets, activity, complaint, setScenario, profileId, setProfile, logComplaint, cancelTicket, renameTicket],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAppState(): AppState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAppState must be used inside AppStateProvider");
  return v;
}
