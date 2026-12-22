// Pure helpers for the submitted-prompt echo in the transcript view.
// No runtime imports: safe to load anywhere (client bundle, probes).

export type EchoEvent = {
  id?: number;
  kind: string;
  content: string;
};

// True once a held prompt shows up in the transcript. The legacy path wraps
// content in a model header, so match on suffix as well as exact equality.
// afterId anchors the match to events recorded after the echo was set:
// without it, resending a prompt identical to an older message would clear
// the echo immediately against that stale message. The anchor is an event
// id, not a list index: the session view loads only the latest events, so
// in a long transcript the window slides at a fixed length and an index
// anchor would end up past the prompt's own event, leaving the echo stuck
// on screen while the turn runs.
export function pendingHasArrived(events: EchoEvent[], pending: string, afterId = 0): boolean {
  return events.some(
    (event) =>
      (event.id === undefined || event.id > afterId) &&
      event.kind === "user" &&
      (event.content.trim() === pending || event.content.trim().endsWith(pending)),
  );
}

// The anchor to record when a prompt is submitted: the newest event id
// currently in the transcript (0 when it is empty).
export function pendingEchoAnchor(events: EchoEvent[]): number {
  return events.reduce((max, event) => Math.max(max, event.id ?? 0), 0);
}
