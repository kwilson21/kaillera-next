// The timer and display callback share one deadline. Only forward dispatches
// enter this model. Replay can spend time without advancing the deadline.
// A missed slot starts a worker clock that can wake between coalesced
// browser callbacks. The browser requests the next wake after handling one.
module rollback_tick_pacing {
  const SPACE_FRAMES: bool
  const USE_COMPLETION: bool
  const WORKER_WAKE: bool
  pure val SLOT = 16667
  pure val TOLERANCE = 250
  val frameGap = if (USE_COMPLETION) 6000 else 10000

  var s: { due: int, last: int, completed: int, now: int, advanced: int, count: int, closelySpaced: bool, workerArmed: bool }

  action init = s' = { due: SLOT, last: -SLOT, completed: -SLOT, now: 0, advanced: 0, count: 0, closelySpaced: false, workerArmed: false }

  action wake(at: int, work: int): bool = all {
    at >= s.now,
    val first = at + TOLERANCE >= s.due and
      (not(SPACE_FRAMES) or at + TOLERANCE >= s.last + frameGap)
    val second = not(SPACE_FRAMES) and first and work < SLOT and at + work >= s.due + 2 * SLOT
    val count = if (second) 2 else if (first) 1 else 0
    s' = { due: s.due + count * SLOT, last: if (second or (first and USE_COMPLETION)) at + work else if (first) at else s.last,
           completed: if (first) at + work else s.completed,
           now: at + (if (first) work else 0), count: count, advanced: s.advanced + count,
           closelySpaced: (first and at + TOLERANCE < s.completed + 6000) or second,
           workerArmed: s.workerArmed or (WORKER_WAKE and first and at + TOLERANCE >= s.due + SLOT) },
  }

  action clockWake(at: int, work: int): bool =
    if (s.workerArmed) wake(at, work) else s' = s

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

  run completedFrameTest = init.then(wake(52000, 12000))
    .then(wake(64500, 4000)).expect((s.count == 0) == USE_COMPLETION)
    .then(wake(70000, 4000)).expect(s.count == (if (SPACE_FRAMES and not(USE_COMPLETION)) 0 else 1))

  run coalescedTimersTest = init.then(wake(33334, 4000)).then(clockWake(43334, 4000))
    .then(clockWake(53334, 4000)).expect(s.advanced == (if (WORKER_WAKE) 3 else 1))
}

module rollback_tick_pacing_before {
  import rollback_tick_pacing(SPACE_FRAMES = false, USE_COMPLETION = false, WORKER_WAKE = false).*
}
module rollback_tick_pacing_from_start {
  import rollback_tick_pacing(SPACE_FRAMES = true, USE_COMPLETION = false, WORKER_WAKE = false).*
}
module rollback_tick_pacing_fixed {
  import rollback_tick_pacing(SPACE_FRAMES = true, USE_COMPLETION = true, WORKER_WAKE = true).*
}
