// Capture uses the current play/recovery state. An agreed checkpoint can
// release buffered frames; a later fault report can invalidate that segment.
module training_capture_quality {
  type Frame = { segment: int, tag: int }

  var s: {
    playing: bool,
    segment: int,
    nextTag: int,
    revision: int,
    pending: Set[Frame],
    eligible: Set[Frame],
    excluded: Set[Frame],
  }

  action init = s' = {
    playing: false,
    segment: 0,
    nextTag: 0,
    revision: 0,
    pending: Set(),
    eligible: Set(),
    excluded: Set(),
  }

  action verifiedStart(tag: int): bool = all {
    not(s.playing),
    s' = s.with("playing", true).with("segment", s.segment + 1).with("nextTag", tag),
  }

  action forward(authored: bool): bool = {
    val frame = { segment: s.segment, tag: s.nextTag }
    s' = s
      .with("nextTag", s.nextTag + 1)
      .with("pending", if (s.playing and authored) s.pending.union(Set(frame)) else s.pending)
      .with("excluded", if (s.playing and authored) s.excluded else s.excluded.union(Set(frame)))
  }

  action normalReplay = s' = s

  action confirmThrough(tag: int): bool = all {
    s.playing and tag < s.nextTag,
    val confirmed = s.pending.filter(frame => frame.tag <= tag)
    s' = s.with("pending", s.pending.exclude(confirmed)).with("eligible", s.eligible.union(confirmed)),
  }

  action pauseForRecovery = all {
    s.playing,
    s' = s
      .with("playing", false)
      .with("pending", Set())
      .with("excluded", s.excluded.union(s.pending)),
  }

  action reportDivergence(segment: int, trustedThrough: int): bool = {
    val affected = s.eligible.filter(frame => frame.segment == segment and frame.tag > trustedThrough)
    val pending = if (s.segment == segment) s.pending else Set()
    s' = s
      .with("playing", s.playing and s.segment != segment)
      .with("pending", s.pending.exclude(pending))
      .with("eligible", s.eligible.exclude(affected))
      .with("excluded", s.excluded.union(affected).union(pending))
      .with("revision", if (affected == Set()) s.revision else s.revision + 1)
  }

  action step = {
    nondet authored = Bool.oneOf()
    nondet startTag = Set(0, 1).oneOf()
    nondet boundary = (-1).to(s.nextTag).oneOf()
    nondet segment = 0.to(s.segment).oneOf()
    any {
      verifiedStart(startTag), forward(authored), normalReplay, confirmThrough(boundary), pauseForRecovery,
      reportDivergence(segment, boundary),
    }
  }

  val allHold = all {
    s.eligible.intersect(s.excluded) == Set(),
    s.pending.intersect(s.excluded) == Set(),
    s.pending.intersect(s.eligible) == Set(),
    s.playing or s.pending == Set(),
    s.pending.forall(frame => frame.segment == s.segment),
  }

  def trainingWindow(segment: int, start: int, end: int): bool =
    start <= end and start.to(end).forall(tag => s.eligible.contains({ segment: segment, tag: tag }))

  run bootAndRecoveryInputsAreExcludedTest = init.then(forward(true)).then(verifiedStart(0)).then(forward(true))
    .then(confirmThrough(0)).then(forward(true)).then(pauseForRecovery).then(forward(true))
    .expect(s.pending == Set() and s.eligible == Set({ segment: 1, tag: 0 }))

  run suppressionAndOrdinaryReplayDoNotAddInputsTest = init.then(verifiedStart(0)).then(forward(true))
    .then(normalReplay).then(forward(false)).then(forward(true)).then(confirmThrough(2))
    .expect(s.eligible == Set({ segment: 1, tag: 0 }, { segment: 1, tag: 2 }) and not(trainingWindow(1, 0, 2)))

  run desyncPurgesTheUntrustedTailTest = init.then(verifiedStart(0)).then(forward(true)).then(forward(true))
    .then(confirmThrough(1)).then(forward(true)).then(reportDivergence(1, 0))
    .expect(not(s.playing) and s.eligible == Set({ segment: 1, tag: 0 }) and s.pending == Set() and s.revision == 1)

  run rewindStartsASeparateSegmentTest = init.then(verifiedStart(0)).then(forward(true)).then(pauseForRecovery)
    .then(verifiedStart(0)).then(forward(true)).then(confirmThrough(0))
    .expect(s.eligible == Set({ segment: 2, tag: 0 }) and allHold)

  run delayedReportKeepsTheNewSegmentRunningTest = init.then(verifiedStart(0)).then(forward(true))
    .then(confirmThrough(0)).then(pauseForRecovery).then(verifiedStart(0)).then(forward(true))
    .then(reportDivergence(1, -1)).then(confirmThrough(0))
    .expect(s.playing and s.eligible == Set({ segment: 2, tag: 0 }) and s.revision == 1)
}

// Two required peers file independent final hashes. The snapshot at frame f
// precedes executing f, and controller tag t takes effect at t + delay.
module training_capture_checkpoint {
  type Check = { frame: int, peers: Set[int], trusted: bool }
  type State = { checks: List[Check], sealed: int }
  var s: State
  pure val delay = 3
  pure val required = Set(1, 2)
  pure def bound(frame: int): int = frame - delay - 1

  action init = s' = { checks: List(
    { frame: 10, peers: Set(), trusted: true },
    { frame: 20, peers: Set(), trusted: true }
  ), sealed: -1 }

  action compare(index: int, peer: int, matches: bool): bool = {
    val check = s.checks.nth(index)
    all {
      not(check.peers.contains(peer)),
      s' = s.with("checks", s.checks.replaceAt(index,
        check.with("peers", check.peers.union(Set(peer))).with("trusted", check.trusted and matches))),
    }
  }

  action seal(index: int): bool = {
    val check = s.checks.nth(index)
    all {
      s.checks.slice(0, index + 1).indices().forall(i => {
        val prior = s.checks.nth(i)
        prior.trusted and prior.peers == required
      }),
      s.sealed < bound(check.frame),
      s' = s.with("sealed", bound(check.frame)),
    }
  }

  action step = {
    nondet index = 0.to(1).oneOf()
    nondet peer = required.oneOf()
    nondet matches = Bool.oneOf()
    any { compare(index, peer, matches), seal(index), s' = s }
  }

  val verifiedPrefix = s.checks.indices().forall(i => {
    val check = s.checks.nth(i)
    s.sealed >= bound(check.frame) implies (check.trusted and check.peers == required)
  })

  run newerMatchCannotSkipAnOlderPeerTest = init
    .then(compare(1, 1, true)).then(compare(1, 2, true))
    .then(compare(0, 1, true)).expect(s.sealed == -1)
    .then(compare(0, 2, true)).then(seal(1)).expect(s.sealed == 16 and verifiedPrefix)

  run unmatchedPeerKeepsTheTailUnsealedTest = init
    .then(compare(0, 1, false)).then(compare(0, 2, true))
    .then(compare(1, 1, true)).then(compare(1, 2, true))
    .expect(s.sealed == -1 and verifiedPrefix)
}
