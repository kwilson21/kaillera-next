// Consent pauses this page's launch, while room and match events keep being
// handled. A response resumes only the launch that still belongs to the page.
module training_consent_prompt {
  var s: {
    encounter: int,
    eligible: bool,
    noticeVersion: int,
    choiceVersion: int,
    choice: str,
    request: int,
    revision: int,
    held: Set[int],
    started: Set[int],
    staleLaunch: bool,
  }

  action init = s' = {
    encounter: 0, eligible: true, noticeVersion: 1, choiceVersion: 0, choice: "unknown",
    request: 0, revision: 0, held: Set(), started: Set(), staleLaunch: false,
  }

  val asks = s.eligible and s.noticeVersion > 0 and s.choiceVersion != s.noticeVersion
  val sharing = s.noticeVersion > 0 and s.choiceVersion == s.noticeVersion and s.choice == "on"

  action launch = s' = if (asks)
    s.with("held", s.held.union(Set(s.encounter)))
  else
    s.with("started", s.started.union(Set(s.encounter)))

  action move(eligible: bool): bool =
    s' = s.with("encounter", s.encounter + 1).with("eligible", eligible)

  action choose(share: bool): bool = all {
    s.held != Set(),
    val current = s.held.intersect(Set(s.encounter))
    val revision = s.revision + 1
    s' = s
      .with("choiceVersion", s.noticeVersion)
      .with("choice", if (share and s.noticeVersion > 0) "pending" else "off")
      .with("revision", revision)
      .with("request", revision)
      .with("held", Set())
      .with("started", s.started.union(current))
      .with("staleLaunch", s.staleLaunch or not(current.subseteq(Set(s.encounter)))),
  }

  action grantResponse(request: int, ok: bool): bool =
    s' = if (s.choice == "pending" and s.request == request and s.revision == request)
      s.with("choice", if (ok) "on" else "off")
    else s

  action turnOff = s' = s.with("choice", "off").with("revision", s.revision + 1)
  action disable = s' = s.with("noticeVersion", 0)

  action step = {
    nondet flag = Bool.oneOf()
    nondet request = 0.to(s.revision).oneOf()
    any { launch, move(flag), choose(flag), grantResponse(request, flag), turnOff, disable }
  }

  val allHold = all {
    not(s.staleLaunch),
    not(sharing) or s.request == s.revision,
    not(sharing) or s.choiceVersion > 0,
  }

  run disabledFeatureStartsImmediatelyTest = init.then(disable).then(launch)
    .expect(s.held == Set() and s.started == Set(0) and not(sharing))

  run choiceReleasesPlayBeforeTheServerAnswersTest = init.then(launch).then(choose(true))
    .expect(s.started == Set(0) and not(sharing))
    .then(grantResponse(1, true)).expect(sharing)

  run decliningOrServiceFailureLeavesSharingOffTest = init.then(launch).then(choose(false))
    .then(move(true)).then(launch).expect(s.started == Set(0, 1) and not(sharing))

  run staleStartDoesNotRunAfterTheRoomChangesTest = init.then(launch).then(move(true))
    .then(choose(false)).expect(s.started == Set())

  run latePositiveResponseCannotUndoWithdrawalTest = init.then(launch).then(choose(true)).then(turnOff)
    .then(grantResponse(1, true)).expect(s.started == Set(0) and not(sharing))
}
