// Local observation only. An epoch represents one continuous usable source.
// Time is discrete; two ticks model the bounded report lifetime.
module network_quality_shadow {
  type Grade = Unknown | Good | Poor
  type Shadow = {
    enabled: bool, sourceVerified: bool, epoch: int, now: int, lastWindow: int,
    shown: Grade, pending: Grade,
  }
  var shadow: Shadow

  pure def cleared(s: Shadow): Shadow =
    s.with("shown", Unknown).with("pending", Unknown).with("lastWindow", -1)
  pure def accept(s: Shadow, grade: Grade): Shadow =
    if (grade == Unknown or s.shown == Unknown or grade == s.shown or grade == s.pending)
      s.with("shown", grade).with("pending", Unknown)
    else
      s.with("pending", grade)

  action init = shadow' = {
    enabled: false, sourceVerified: true, epoch: 0, now: 0, lastWindow: -1, shown: Unknown, pending: Unknown,
  }

  action activate(isOn: bool): bool =
    shadow' = cleared(shadow).with("enabled", isOn).with("epoch", shadow.epoch + 1)

  action invalidate =
    shadow' = cleared(shadow).with("epoch", shadow.epoch + 1)

  action markUnverified =
    shadow' = cleared(shadow).with("sourceVerified", false).with("epoch", shadow.epoch + 1)

  action replaceMatch =
    shadow' = cleared(shadow).with("sourceVerified", true).with("epoch", shadow.epoch + 1)

  action advance = {
    val later = shadow.with("now", shadow.now + 1)
    shadow' = if (later.lastWindow >= 0 and later.now - later.lastWindow > 2)
      cleared(later).with("epoch", later.epoch + 1)
    else later
  }

  action sample(epoch: int, at: int, grade: Grade): bool = {
    val eligible = shadow.enabled and shadow.sourceVerified and epoch == shadow.epoch and
      at == shadow.now and at > shadow.lastWindow
    shadow' = if (eligible) accept(shadow, grade).with("lastWindow", at)
      else shadow
  }

  action step = any {
    activate(true),
    activate(false),
    invalidate,
    markUnverified,
    replaceMatch,
    advance,
    nondet grade = Set(Unknown, Good, Poor).oneOf()
    nondet epoch = Set(shadow.epoch, shadow.epoch - 1).oneOf()
    nondet at = Set(shadow.now, shadow.now - 1).oneOf()
    sample(epoch, at, grade),
  }

  val allHold = all {
    (not(shadow.enabled) or not(shadow.sourceVerified)) implies (shadow.shown == Unknown and shadow.pending == Unknown),
    shadow.lastWindow < 0 implies (shadow.shown == Unknown and shadow.pending == Unknown),
    shadow.shown != Unknown implies shadow.now - shadow.lastWindow <= 2,
    shadow.pending != Unknown implies (shadow.shown != Unknown and shadow.shown != shadow.pending),
  }

  run distinctWindowsTest = init.then(activate(true)).then(sample(1, 0, Good))
    .then(advance).then(sample(1, 1, Poor)).then(sample(1, 1, Poor))
    .expect(shadow.shown == Good and shadow.pending == Poor)
    .then(advance).then(sample(1, 2, Poor)).expect(shadow.shown == Poor)

  run invalidationTest = init.then(activate(true)).then(sample(1, 0, Good))
    .then(invalidate).then(sample(1, 0, Poor)).expect(shadow.shown == Unknown)
    .then(sample(2, 0, Good)).then(advance).then(sample(2, 1, Unknown))
    .expect(shadow.shown == Unknown and shadow.pending == Unknown)
    .then(activate(false)).then(sample(3, 1, Good)).expect(shadow.shown == Unknown)

  run terminalRecoveryTest = init.then(activate(true)).then(sample(1, 0, Good))
    .then(markUnverified).then(advance).then(sample(2, 1, Poor))
    .expect(shadow.shown == Unknown)
    .then(activate(true)).then(sample(3, 1, Good)).expect(shadow.shown == Unknown)
    .then(replaceMatch).then(sample(4, 1, Good)).expect(shadow.shown == Good)

  run briefHoldBetweenPollsTest = init.then(activate(true)).then(sample(1, 0, Good))
    .then(advance).then(sample(1, 1, Poor)).then(invalidate)
    .then(advance).then(sample(1, 2, Poor))
    .expect(shadow.shown == Unknown and shadow.pending == Unknown)
    .then(advance).then(sample(2, 3, Poor)).expect(shadow.shown == Poor)

  run staleTest = init.then(activate(true)).then(sample(1, 0, Good))
    .then(advance).then(advance).then(advance).then(sample(1, 2, Good))
    .expect(shadow.shown == Unknown and shadow.pending == Unknown)
}
