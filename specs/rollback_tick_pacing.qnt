// The timer and display callback share one deadline. Only forward dispatches
// enter this model. Replay can spend time without advancing the deadline.
module rollback_tick_pacing {
  const SPACE_FRAMES: bool
  pure val SLOT = 16667
  pure val TOLERANCE = 250
  pure val FRAME_GAP = 10000

  var s: { due: int, last: int, now: int, advanced: int, count: int, closelySpaced: bool }

  action init = s' = { due: SLOT, last: -SLOT, now: 0, advanced: 0, count: 0, closelySpaced: false }

  action wake(at: int, work: int): bool = all {
    at >= s.now,
    val first = at + TOLERANCE >= s.due and
      (not(SPACE_FRAMES) or at + TOLERANCE >= s.last + FRAME_GAP)
    val second = not(SPACE_FRAMES) and first and work < SLOT and at + work >= s.due + 2 * SLOT
    val count = if (second) 2 else if (first) 1 else 0
    s' = { due: s.due + count * SLOT, last: if (second) at + work else if (first) at else s.last,
           now: at + (if (first) work else 0), count: count, advanced: s.advanced + count,
           closelySpaced: (first and at + TOLERANCE < s.last + FRAME_GAP) or second },
  }

  action step = {
    nondet idle = oneOf(Set(0, 2000, 6000, 10000, 16000, 32000, 60000))
    nondet work = oneOf(Set(3000, 13000, 17000))
    wake(s.now + idle, work)
  }

  val forwardFramesAreSpaced = not(s.closelySpaced) and s.count <= 1

  run latePumpTest = init.then(wake(52000, 4000))
    .expect(forwardFramesAreSpaced == SPACE_FRAMES)
    .then(wake(58000, 4000)).expect(s.count == (if (SPACE_FRAMES) 0 else 1))
    .then(wake(64000, 4000)).expect(s.count == (if (SPACE_FRAMES) 1 else 0))

  run replayTimeDoesNotEnableBatchTest = init.then(wake(38000, 13000))
    .expect(forwardFramesAreSpaced == SPACE_FRAMES)

  run displayWakesBetweenCoarseTimersTest = init.then(wake(16667, 4000))
    .then(wake(33334, 4000)).then(wake(38000, 4000))
    .then(wake(50001, 4000)).then(wake(66668, 4000))
    .expect(s.advanced == 4)
}

module rollback_tick_pacing_before {
  import rollback_tick_pacing(SPACE_FRAMES = false).*
}
module rollback_tick_pacing_fixed {
  import rollback_tick_pacing(SPACE_FRAMES = true).*
}
