// Receiver feed order has to include the native replay steps. Several late
// corrections can be pending together, or can arrive around separate rewinds.
module training_replay {
  type State = { pending: Set[int], seen: Set[int], accepted: Set[int], rewinds: int }
  var s: State
  pure val slots = Set(1, 2)

  action init = s' = { pending: Set(), seen: Set(), accepted: Set(), rewinds: 0 }

  action feed(slot: int): bool = all {
    not(s.seen.contains(slot)),
    s' = s.with("pending", s.pending.union(Set(slot))).with("seen", s.seen.union(Set(slot))),
  }

  action replay = all {
    s.pending != Set(),
    s' = s.with("pending", Set()).with("accepted", s.accepted.union(s.pending)).with("rewinds", s.rewinds + 1),
  }

  action step = {
    nondet slot = slots.oneOf()
    any { feed(slot), replay, s' = s }
  }

  val accountsForEveryCorrection = all {
    s.pending.intersect(s.accepted) == Set(),
    s.pending.union(s.accepted) == s.seen,
    s.rewinds <= s.accepted.size(),
  }

  run oneReplayCanAbsorbBothCorrectionsTest = init.then(feed(1)).then(feed(2)).then(replay)
    .expect(s.rewinds == 1 and s.accepted == slots)

  run aFeedBetweenReplayStepsCanCauseASecondRewindTest = init.then(feed(1)).then(replay).then(feed(2)).then(replay)
    .expect(s.rewinds == 2 and s.accepted == slots)
}
