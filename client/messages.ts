import { useSyncExternalStore } from "react";
import { errorText } from "../shared/swarm";

/** What a swarm's composer holds. Kept here because leaving the Board tab unmounts the composer, also mid-send. */
interface Message {
  readonly text: string;
  /** The text being sent; null when no send is in flight. */
  readonly sending: string | null;
  /** What went wrong with the last send, as shown; "" when nothing did. */
  readonly error: string;
}

const EMPTY: Message = { text: "", sending: null, error: "" };
/** By swarm id. Only messages that differ from EMPTY are kept. */
const messages = new Map<string, Message>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const messageOf = (swarmId: string): Message => messages.get(swarmId) ?? EMPTY;

function update(swarmId: string, change: Partial<Message>): void {
  const next = { ...messageOf(swarmId), ...change };
  if (next.text === "" && next.sending === null && next.error === "") messages.delete(swarmId);
  else messages.set(swarmId, next);
  for (const listener of listeners) listener();
}

export function useMessage(swarmId: string): Message {
  const get = () => messageOf(swarmId);
  return useSyncExternalStore(subscribe, get, get);
}

/** Emptying the text drops the error of its last send too. */
export const typeMessage = (swarmId: string, text: string): void => update(swarmId, text === "" ? { text, error: "" } : { text });

/** Replaces what was typed and drops the last send's error. A send in flight goes on. */
export const startMessage = (swarmId: string, text: string): void => update(swarmId, { text, error: "" });

/** Whether the daemon never answered, so the message may have been delivered: the SDK's request timeout, or a connection lost after sending. */
function unanswered(err: unknown): boolean {
  return err instanceof Error && (("outcome" in err && err.outcome === "unknown") || ("code" in err && err.code === "DAEMON_REQUEST_TIMEOUT"));
}

/** Sends the swarm's text. Does nothing while a send is in flight. The text stays until it is delivered, and an edit made meanwhile stays after. */
export async function sendMessage(swarmId: string, send: (input: { id: string; text: string }) => Promise<unknown>): Promise<void> {
  const { text, sending } = messageOf(swarmId);
  if (sending !== null || text.trim() === "") return;
  update(swarmId, { sending: text, error: "" });
  try {
    await send({ id: swarmId, text });
    update(swarmId, { sending: null, ...(messageOf(swarmId).text === text ? { text: "" } : {}) });
  } catch (err) {
    const what = unanswered(err) ? "No answer, so the message may have arrived" : "Send failed";
    update(swarmId, { sending: null, text: messageOf(swarmId).text || text, error: `${what}: ${errorText(err) || "unknown error"}` });
  }
}
