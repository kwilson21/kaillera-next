/**
 * Which of its own inputs a page sends a peer again when it switches from
 * the unreliable input channel to the reliable one.
 *
 * On the unreliable channel (`rollback-input`: unordered, no retransmits)
 * packets carry the current input and a bounded tail of earlier inputs.
 * The page switches to the reliable channel when its health
 * monitor sees the unreliable one stuck (DC-FALLBACK reason=buffer,
 * reason=ack-stale) or the channel closes (reason=rb-dc-close). From then on
 * packets carry their own frame's input alone, so an input lost just before
 * the switch and not acked was sent by nothing: the peer stalled on the hole
 * until it asked for it (RB-INPUT-ASK), or before #235 until its 5 s
 * deadline. specs/input_transport.qnt models it:
 * `unackedInputsAreSentAgainAtTheSwitch` is violated by the switch as it was
 * (input_transport_current) and holds when the page sends these again
 * (input_transport_fixed).
 *
 * Both the per-packet tail and the larger resend at the switch select a
 * range from the page's retained inputs. The ack is the newest frame the
 * peer received. Older holes outside the packet tail can still need a resend.
 *
 * Verified with LemmaScript (Dafny backend); see LemmaScript-files.txt.
 */

/**
 * The frames to send again, oldest first: every frame after the ack up to
 * the newest, or the newest `max` of them when there are more.
 *
 * @param ack     the newest frame the peer has acked (-1: none)
 * @param newest  the newest frame the page has made an input for
 * @param max     send at most this many
 */
export function framesToSendAgain(ack: number, newest: number, max: number): number[] {
  const frames: number[] = [];
  let first = ack + 1;
  if (first < newest - max + 1) first = newest - max + 1;
  if (first < 0) first = 0;
  let f = first;
  while (f <= newest) {
    frames.push(f);
    f = f + 1;
  }
  return frames;
}
