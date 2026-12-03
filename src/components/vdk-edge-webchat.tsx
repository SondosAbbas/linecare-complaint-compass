import { useEffect, useRef, useState } from "react";
import { EDGE_BASE_URL, EDGE_BOT_ID, EDGE_CONFIG_URL, EDGE_CSS_URL, EDGE_SCRIPT_URL } from "@/lib/botpress-config";
import {
  cancelRequestId,
  isApprovalConfirmation,
  isApprovalReply,
  isTicketDraft,
  parseTicketEvent,
  parseTicketFromBotText,
  RecentTicketEventDeduper,
  ticketFromDraft,
  type ClientContext,
  type TicketEvent,
} from "@/lib/botpress-sync";
import type { Ticket } from "@/lib/fixmyline";

type Off = () => void;
interface EdgeEventSource { on?: (event: string, fn: (m: unknown) => void) => Off }
interface EdgeConversation extends EdgeEventSource { on: (event: string, fn: (m: unknown) => void) => Off }
interface EdgeInstance extends EdgeEventSource { destroy: () => void }
interface EdgeWebchat extends EdgeEventSource {
  mount: (opts: Record<string, unknown>) => Promise<EdgeInstance>;
  setUserData: (d: Record<string, string | number | boolean>) => void;
  events?: EdgeEventSource;
}
declare global {
  interface Window { VdkEdgeWebchat?: EdgeWebchat }
}

let scriptPromise: Promise<void> | null = null;
function loadEdge(): Promise<void> {
  if (!document.querySelector(`link[href="${EDGE_CSS_URL}"]`)) {
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = EDGE_CSS_URL;
    document.head.appendChild(css);
  }
  if (window.VdkEdgeWebchat) return Promise.resolve();
  scriptPromise ??= new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = EDGE_SCRIPT_URL;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => { scriptPromise = null; el.remove(); reject(new Error("Edge script failed")); };
    document.head.appendChild(el);
  });
  return scriptPromise;
}

async function loadBotConfig(): Promise<Record<string, unknown>> {
  try {
    const r = await fetch(EDGE_CONFIG_URL);
    const j = (await r.json()) as { webchat?: Record<string, unknown> };
    return j.webchat ?? {};
  } catch {
    return {};
  }
}

function textOf(m: unknown): string {
  if (typeof m === "string") return m;
  if (!m || typeof m !== "object") return "";
  const o = m as Record<string, unknown>;
  const p = (o["payload"] ?? o) as Record<string, unknown>;
  if (typeof p["text"] === "string") return p["text"];
  return typeof o["text"] === "string" ? o["text"] : "";
}

const toData = (c: ClientContext) => ({ ...c }) as Record<string, string>;

function parseRawMessage(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function addEventType(raw: unknown, type: string): unknown {
  const parsed = parseRawMessage(raw);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return { ...(parsed as Record<string, unknown>), type };
  }
  return { type, payload: parsed };
}

function isReplayedMessage(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  const payload = record["payload"];
  return record["replayed"] === true ||
    (payload !== null && typeof payload === "object" && !Array.isArray(payload) &&
      (payload as Record<string, unknown>)["replayed"] === true);
}

/** Botpress Edge Webchat mounted in #edge-chat; knows the active client card and syncs tickets. */
export function VdkEdgeWebchat({
  context,
  tickets,
  onTicketEvent,
  onTicketRenamed,
}: {
  context: ClientContext;
  tickets: Ticket[];
  onTicketEvent: (e: TicketEvent) => string | boolean;
  onTicketRenamed: (fromId: string, toId: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const ctxRef = useRef(context);
  ctxRef.current = context;
  const ticketsRef = useRef(tickets);
  ticketsRef.current = tickets;
  const onEvent = useRef(onTicketEvent);
  onEvent.current = onTicketEvent;
  const onRename = useRef(onTicketRenamed);
  onRename.current = onTicketRenamed;
  const deduperRef = useRef<RecentTicketEventDeduper | null>(null);
  if (!deduperRef.current) deduperRef.current = new RecentTicketEventDeduper();

  // Mount once with cleanup; the chat never re-mounts on client switches.
  useEffect(() => {
    let disposed = false;
    let instance: EdgeInstance | null = null;
    let offMsg: Off | null = null;
    const additionalOffs: Off[] = [];
    let observer: MutationObserver | null = null;
    let draft: string | null = null;
    let localId: string | null = null;
    let pendingCancelId: string | null = null;
    const host = hostRef.current;
    if (!host) return;
    const target = document.createElement("div");
    target.id = "edge-chat";
    target.className = "size-full";
    host.appendChild(target);

    const processEvent = (event: TicketEvent, sourceText = ""): string | boolean => {
      if (!deduperRef.current?.shouldAccept(event, sourceText)) {
        return event.type === "created" ? event.ticketId ?? localId ?? true : true;
      }
      if (event.type === "created" && localId) {
        const previousId = localId;
        if (event.ticketId) onRename.current(previousId, event.ticketId);
        localId = null;
        draft = null;
        return event.ticketId ?? previousId;
      }
      const result = onEvent.current(event);
      if (event.type === "created") draft = null;
      if (event.type === "cancelled") pendingCancelId = null;
      return result;
    };

    const processBotText = (text: string): string | boolean => {
      const normalized = text.trim();
      if (!normalized) return false;

      if (draft && isApprovalConfirmation(normalized)) {
        const event = ticketFromDraft(draft, normalized);
        const result = processEvent(event, normalized);
        draft = null;
        return result;
      }

      const event = parseTicketFromBotText(normalized, pendingCancelId ?? undefined);
      if (event) return processEvent(event, normalized);
      if (isTicketDraft(normalized)) {
        draft = normalized;
        localId = null;
      }
      return false;
    };

    const processRawMessage = (raw: unknown, typeHint?: string): string | boolean => {
      const parsed = parseRawMessage(raw);
      if (isReplayedMessage(parsed)) return false;
      const typed = typeHint ? addEventType(parsed, typeHint) : parsed;
      const event = parseTicketEvent(typed);
      const messageText = textOf(parsed);
      if (event) return processEvent(event, messageText || typeHint || "");
      if (typeHint && /cancel/i.test(typeHint) && pendingCancelId) {
        return processEvent({ type: "cancelled", ticketId: pendingCancelId }, messageText || typeHint);
      }
      return messageText ? processBotText(messageText) : false;
    };

    const emit = (raw: unknown, type: string) => {
      const typed = addEventType(raw, type);
      const event = parseTicketEvent(typed);
      if (!event) return { ok: false, error: "Ticket details are missing" };
      const result = processEvent(event, textOf(parseRawMessage(raw)) || type);
      const ticketId = event.type === "cancelled"
        ? event.ticketId
        : typeof result === "string"
          ? result
          : event.ticketId;
      return { ok: result !== false, ...(ticketId ? { ticketId } : {}), subscriberId: ctxRef.current.subscriberId };
    };

    const subscribeIfAvailable = (source: EdgeEventSource | undefined, eventName: string) => {
      if (!source?.on) return;
      try {
        const off = source.on(eventName, (message) => processRawMessage(message, eventName));
        if (typeof off === "function") additionalOffs.push(off);
      } catch {
        // Some published webchat builds do not expose the optional event API.
      }
    };

    const onWindowMessage = (event: MessageEvent) => {
      if (event.origin !== new URL(EDGE_BASE_URL).origin) return;
      processRawMessage(event.data);
    };
    window.addEventListener("message", onWindowMessage);

    const pendingRows = new Map<Element, number>();
    const lastProcessedText = new WeakMap<Element, string>();
    const processBotRow = (row: Element) => {
      const message = (row as HTMLElement).innerText?.trim() || row.textContent?.trim() || "";
      if (!message || lastProcessedText.get(row) === message) return;
      const previousTimer = pendingRows.get(row);
      if (previousTimer !== undefined) window.clearTimeout(previousTimer);
      const timer = window.setTimeout(() => {
        pendingRows.delete(row);
        if (!row.isConnected) return;
        const finalMessage = (row as HTMLElement).innerText?.trim() || row.textContent?.trim() || "";
        if (!finalMessage || lastProcessedText.get(row) === finalMessage) return;
        lastProcessedText.set(row, finalMessage);
        processBotText(finalMessage);
      }, 350);
      pendingRows.set(row, timer);
    };
    const inspectBotNode = (node: Node) => {
      const element = node instanceof Element ? node : node.parentElement;
      if (!element) return;
      const directRow = element.closest(".vdk-edge-row.vdk-edge-bot");
      if (directRow) processBotRow(directRow);
      if (element.matches(".vdk-edge-row.vdk-edge-bot")) processBotRow(element);
      element.querySelectorAll(".vdk-edge-row.vdk-edge-bot").forEach(processBotRow);
    };

    const onMutations = (mutations: MutationRecord[]) => {
      for (const mutation of mutations) {
        inspectBotNode(mutation.target);
        mutation.addedNodes.forEach(inspectBotNode);
      }
    };

    void (async () => {
      try {
        const [config] = await Promise.all([loadBotConfig(), loadEdge()]);
        const edge = window.VdkEdgeWebchat;
        if (disposed || !edge) return;
        for (const eventName of ["message", "ticket_created", "ticket_cancelled"]) {
          subscribeIfAvailable(edge, eventName);
          subscribeIfAvailable(edge.events, eventName);
        }
        edge.setUserData(toData(ctxRef.current));
        const inst = await edge.mount({
          ...config,
          target: "#edge-chat",
          mode: "embed",
          botId: EDGE_BOT_ID,
          baseUrl: EDGE_BASE_URL,
          context: { client: ctxRef.current },
          actions: {
            get_client_context: async () => ctxRef.current,
            create_ticket: async (input: unknown) => emit(input, "ticket_created"),
            cancel_ticket: async (input: unknown) => emit(input, "ticket_cancelled"),
            list_tickets: async () =>
              ticketsRef.current.map((t) => ({ ticketId: t.id, status: t.status, issue: t.summary[0], subscriber: t.subscriber })),
          },
          onConversationChange: (conv: EdgeConversation) => {
            offMsg?.();
            draft = null;
            localId = null;
            offMsg = conv.on("message", (m) => {
              const msg = (m ?? {}) as Record<string, unknown>;
              if (msg["replayed"]) return; // history, already synced
              const text = textOf(msg);
              if (msg["direction"] === "outgoing") {
                const cancelId = cancelRequestId(text);
                if (cancelId) pendingCancelId = cancelId;
                // User approved the pending draft: log it right away.
                if (draft && isApprovalReply(text)) {
                  const ev = ticketFromDraft(draft);
                  const id = processEvent(ev, `approval:${draft}`);
                  localId = typeof id === "string" && !ev.ticketId ? id : null;
                  draft = null;
                }
                return;
              }
              const ev = parseTicketEvent(msg["payload"]) ?? parseTicketFromBotText(text);
              if (ev) {
                processEvent(ev, text);
                return;
              }
              processBotText(text);
            });
          },
        });
        if (disposed) inst.destroy();
        else {
          instance = inst;
          subscribeIfAvailable(inst, "message");
          subscribeIfAvailable(inst, "ticket_created");
          subscribeIfAvailable(inst, "ticket_cancelled");
          target.querySelectorAll(".vdk-edge-row.vdk-edge-bot").forEach((row) => {
            lastProcessedText.set(row, (row as HTMLElement).innerText?.trim() || row.textContent?.trim() || "");
          });
          observer = new MutationObserver(onMutations);
          observer.observe(target, { childList: true, subtree: true, characterData: true });
          setStatus("ready");
        }
      } catch (err) {
        console.error("[FixMyLine] Edge webchat failed", err);
        if (!disposed) setStatus("failed");
      }
    })();

    return () => {
      disposed = true;
      offMsg?.();
      additionalOffs.forEach((off) => off());
      observer?.disconnect();
      pendingRows.forEach((timer) => window.clearTimeout(timer));
      window.removeEventListener("message", onWindowMessage);
      instance?.destroy();
      target.remove();
    };
  }, []);

  // Push the active client card to the agent whenever it changes.
  const key = JSON.stringify(context);
  useEffect(() => {
    window.VdkEdgeWebchat?.setUserData(toData(context));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, status]);

  return (
    <div className="relative size-full" aria-label="FixMyLine AI agent chat">
      <div ref={hostRef} className="size-full" />
      {status !== "ready" && (
        <p className="pointer-events-none absolute inset-0 grid place-items-center text-sm text-muted-foreground">
          {status === "failed" ? "The AI agent couldn't load. Please refresh the page." : "Connecting to the AI agent…"}
        </p>
      )}
    </div>
  );
}
