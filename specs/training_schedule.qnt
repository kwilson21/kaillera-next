// A scheduler claims a milestone from a verified dataset manifest. A late
// result is usable only while its claim and the underlying consent still hold.
module training_schedule {
  type Job = { milestone: int, eligibilityVersion: int }
  type Claim = { job: Job, attempt: int }

  var s: {
    milestone: int,
    eligibilityVersion: int,
    nextAttempt: int,
    running: Set[Claim],
    completed: Set[Job],
    qualified: Set[Claim],
  }

  action init = s' = {
    milestone: 0,
    eligibilityVersion: 0,
    nextAttempt: 1,
    running: Set(),
    completed: Set(),
    qualified: Set(),
  }

  action newMatches(milestone: int): bool = all {
    milestone >= s.milestone,
    s' = s.with("milestone", milestone),
  }

  // An expired trace or withdrawn contributor can lower usable coverage.
  action invalidate(milestone: int): bool = all {
    milestone <= s.milestone,
    s' = s
      .with("eligibilityVersion", s.eligibilityVersion + 1)
      .with("milestone", milestone)
      .with("running", Set())
      .with("qualified", Set()),
  }

  action scheduledCheck = {
    val job = { milestone: s.milestone, eligibilityVersion: s.eligibilityVersion }
    val canStart = job.milestone > 0 and s.running == Set() and not(s.completed.contains(job))
    val claim = { job: job, attempt: s.nextAttempt }
    s' = if (canStart) s.with("running", Set(claim)).with("nextAttempt", s.nextAttempt + 1) else s
  }

  action lostWorker = all {
    s.running != Set(),
    s' = s.with("running", Set()),
  }

  action finish(attempt: int, passed: bool): bool = {
    val current = s.running.filter(claim => claim.attempt == attempt)
    val finished = current.map(claim => claim.job)
    s' = s
      .with("running", s.running.exclude(current))
      .with("completed", s.completed.union(finished))
      .with("qualified", if (passed) s.qualified.union(current) else s.qualified)
  }

  action step = {
    nondet milestone = Set(0, 1, 2).oneOf()
    nondet attempt = 0.to(s.nextAttempt).oneOf()
    nondet passed = Bool.oneOf()
    any { newMatches(milestone), invalidate(milestone), scheduledCheck, lostWorker, finish(attempt, passed) }
  }

  val allHold = all {
    s.running.size() <= 1,
    s.running.forall(claim =>
      claim.job.milestone > 0 and claim.job.eligibilityVersion == s.eligibilityVersion
        and not(s.completed.contains(claim.job))
    ),
    s.qualified.forall(claim =>
      s.completed.contains(claim.job) and claim.job.eligibilityVersion == s.eligibilityVersion
    ),
  }

  run waitsForUsableCoverageTest = init.then(scheduledCheck).expect(s.running == Set())

  run duplicateChecksStartOneWorkerTest = init.then(newMatches(1)).then(scheduledCheck).then(scheduledCheck)
    .expect(s.running.size() == 1 and s.nextAttempt == 2)

  run completedMilestoneIsNotRetrainedTest = init.then(newMatches(1)).then(scheduledCheck).then(finish(1, false))
    .then(scheduledCheck).expect(s.running == Set() and s.qualified == Set())
    .then(newMatches(2)).then(scheduledCheck).expect(s.running.size() == 1 and s.nextAttempt == 3)

  run newerMatchesDoNotCancelTrainingTest = init.then(newMatches(1)).then(scheduledCheck).then(newMatches(2))
    .then(finish(1, true)).expect(s.qualified.size() == 1)

  run lateResultCannotFinishARetryTest = init.then(newMatches(1)).then(scheduledCheck).then(lostWorker)
    .then(scheduledCheck).then(finish(1, true)).expect(s.qualified == Set() and s.running.size() == 1)
    .then(finish(2, true)).expect(s.qualified.size() == 1 and s.running == Set())

  run withdrawalDuringTrainingRejectsItsResultTest = init.then(newMatches(1)).then(scheduledCheck)
    .then(invalidate(0)).then(finish(1, true)).expect(s.qualified == Set())
    .then(scheduledCheck).expect(s.running == Set())

  run expiryAfterTrainingInvalidatesQualificationTest = init.then(newMatches(1)).then(scheduledCheck)
    .then(finish(1, true)).then(invalidate(1)).expect(s.qualified == Set())
    .then(scheduledCheck).expect(s.running.size() == 1)
}

// A receiver's seat number only addresses a controller. It may be reassigned
// within the match, so the authored row must also come from the same grant.
module training_dataset_join {
  type Grant = { contributor: int, revision: int }
  type Owner = { matchId: int, slot: int, grant: Grant, tag: int, ownerSpan: int }
  type Request = { matchId: int, slot: int, grant: Grant, tag: int, ownerSpan: int }
  var chosen: Set[Owner]
  pure val wanted: List[Request] = List(
    { matchId: 1, slot: 0, grant: { contributor: 2, revision: 3 }, tag: 8, ownerSpan: 4 },
    { matchId: 1, slot: 0, grant: { contributor: 2, revision: 3 }, tag: 9, ownerSpan: 4 }
  )

  action init = chosen' = Set()

  pure def matches(owner: Owner, request: Request): bool = all {
    owner.matchId == request.matchId,
    owner.slot == request.slot,
    owner.grant == request.grant,
    owner.tag == request.tag,
    owner.ownerSpan == request.ownerSpan,
  }

  action add(row: Owner): bool = all {
    wanted.indices().exists(i => matches(row, wanted.nth(i))),
    chosen' = chosen.union(Set(row)),
  }

  action step = {
    nondet player = Set(2, 5).oneOf()
    nondet revision = Set(3, 6).oneOf()
    nondet ownerSpan = Set(4, 7).oneOf()
    nondet tag = Set(8, 9, 10).oneOf()
    any {
      add({ matchId: 1, slot: 0, grant: { contributor: player, revision: revision }, ownerSpan: ownerSpan, tag: tag }),
      chosen' = chosen,
    }
  }

  val everyLabelHasTheRightOwner = chosen.forall(owner => wanted.indices().exists(i => matches(owner, wanted.nth(i))))

  run noSeatReuseRevisionOrSegmentMixTest = init
    .then(add({ matchId: 1, slot: 0, grant: { contributor: 2, revision: 3 }, ownerSpan: 4, tag: 8 }))
    .expect(chosen.size() == 1 and everyLabelHasTheRightOwner)
}
