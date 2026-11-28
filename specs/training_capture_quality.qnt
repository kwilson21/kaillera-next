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
