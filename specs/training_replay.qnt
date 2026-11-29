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

// Only the training set may change lookup statistics. Evaluation uses the
// already frozen policy against a later, separate series of controller inputs.
module training_policy {
  type State = { mode: str, observations: int, frozen: int, score: int }
  var s: State
  action init = s' = { mode: "fit", observations: 0, frozen: 0, score: 0 }
  action fit = all {
    s.mode == "fit",
    s' = s.with("observations", s.observations + 1),
  }
  action freeze = all {
    s.mode == "fit",
    s' = s.with("mode", "score").with("frozen", s.observations),
  }
  action score = all {
    s.mode == "score",
    s' = s.with("score", s.score + 1),
  }
  action step = any { fit, freeze, score }
  val testDoesNotTrain = s.mode == "score" implies s.observations == s.frozen
  run scoringLeavesFitFrozenTest = init.then(fit).then(freeze).then(score).then(score)
    .expect(s.observations == 1 and s.score == 2 and testDoesNotTrain)
}
