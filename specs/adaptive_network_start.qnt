// The local selector may offer a delay for a fresh automatic Rollback
// start. The existing engine-start handshake carries the chosen value.
// This model covers the selection boundary above specs/engine_start.qnt.
module adaptive_network_start {
  type Start = AutoRollback | Manual | Saved | Solo | Classic
  type Proposal = { generation: int, delay: int }
  type Room = {
    generation: int,
    active: bool,
    proposal: Proposal,
    hostDelay: int,
    guestDelay: int,
    start: Start,
    ordinaryDelay: int,
    fixedMinimum: int,
    proposalUsed: bool,
    activeAtStart: bool,
    generationAtStart: int,
  }

  pure val noProposal = { generation: -1, delay: -1 }
  pure def supported(delay: int): bool = delay >= 1 and delay <= 9

  pure def eligible(s: Room, kind: Start, fixedMinimum: int): bool =
    kind == AutoRollback and fixedMinimum == 0 and s.active and
      s.generation == s.proposal.generation and supported(s.proposal.delay)

  var room: Room
  action init = room' = {
    generation: 0, active: false, proposal: noProposal,
    hostDelay: -1, guestDelay: -1, start: AutoRollback, ordinaryDelay: -1, fixedMinimum: 0,
    proposalUsed: false, activeAtStart: false, generationAtStart: -1,
  }

  // Changes to the model, its activation, or the roster invalidate its
  // old proposal. During play this affects future starts only.
  action refresh(active: bool): bool = all {
    room.generation < 4,
    room' = room.with("generation", room.generation + 1).with("active", active),
  }

  action recommend(generation: int, delay: int): bool = all {
    room.hostDelay == -1, generation <= room.generation,
    room' = room.with("proposal", { generation: generation, delay: delay }),
  }

  action commitStart(kind: Start, baseline: int, fixedMinimum: int, apply: bool): bool = all {
    room.hostDelay == -1,
    kind == Saved or baseline >= fixedMinimum,
    val useProposal = apply and eligible(room, kind, fixedMinimum)
    room' = room.with("start", kind)
      .with("ordinaryDelay", baseline)
      .with("fixedMinimum", fixedMinimum)
      .with("proposalUsed", useProposal)
      .with("activeAtStart", room.active)
      .with("generationAtStart", room.generation)
      .with("hostDelay", if (useProposal) room.proposal.delay else baseline),
  }

  action start(kind: Start, baseline: int, fixedMinimum: int): bool =
    commitStart(kind, baseline, fixedMinimum, true)

  // End the match without changing model activation. A later start may
  // observe fresh probes, but the ended match's proposal is stale.
  action endMatch = all {
    room.hostDelay >= 0, room.generation < 4,
    room' = room.with("generation", room.generation + 1)
      .with("hostDelay", -1).with("guestDelay", -1)
      .with("ordinaryDelay", -1).with("fixedMinimum", 0)
      .with("proposalUsed", false).with("activeAtStart", false).with("generationAtStart", -1),
  }

  // The joining or returning guest consumes the host's committed delay.
  // Its locally computed recommendation has no authority at this boundary.
  // A zero-delay game's first join follows the existing rearm in engine_start.qnt.
  action admit = all {
    room.hostDelay > 0, room.guestDelay == -1,
    room' = room.with("guestDelay", room.hostDelay),
  }

  action disconnect = all {
    room.guestDelay >= 0,
    room' = room.with("guestDelay", -1),
  }

  action step = any {
    nondet activate = Set(false, true).oneOf()
    refresh(activate),
    nondet generation = Set(0, 1, 2, 3, 4).oneOf()
    nondet delay = Set(-1, 0, 1, 4, 9, 10, 12).oneOf()
    recommend(generation, delay),
    nondet kind = Set(AutoRollback, Manual, Saved, Solo, Classic).oneOf()
    nondet baseline = (
      if (kind == Solo) Set(0)
      else if (kind == Saved) Set(0, 1, 4, 9, 12)
      else Set(1, 4, 9, 12)
    ).oneOf()
    nondet fixedMinimum = Set(0, 4, 9).oneOf()
    nondet apply = Set(false, true).oneOf()
    commitStart(kind, baseline, fixedMinimum, apply),
    endMatch,
    admit,
    disconnect,
    room' = room,
  }

  val allHold = and {
    room.guestDelay >= 0 implies room.guestDelay == room.hostDelay,
    room.proposalUsed implies and {
      room.start == AutoRollback,
      room.fixedMinimum == 0,
      room.activeAtStart,
      room.proposal.generation == room.generationAtStart,
      supported(room.proposal.delay),
      room.hostDelay == room.proposal.delay,
    },
    room.hostDelay >= 0 and not(room.proposalUsed) implies room.hostDelay == room.ordinaryDelay,
    room.hostDelay >= 0 and room.start != Saved implies room.hostDelay >= room.fixedMinimum,
  }

  run freshProposalSurvivesDisableAndReplacementTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(start(AutoRollback, 2, 0))
    .then(admit)
    .then(disconnect)
    .then(refresh(false))
    .then(admit)
    .expect(allHold and room.guestDelay == 4 and room.hostDelay == 4)

  run shadowCommitsTheOrdinaryDelayTest = init
    .then(refresh(true))
    .then(recommend(1, 5))
    .then(commitStart(AutoRollback, 7, 0, false))
    .then(admit)
    .expect(allHold and room.guestDelay == 7 and not(room.proposalUsed))

  run staleProposalFallsBackTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(refresh(true))
    .then(start(AutoRollback, 2, 0))
    .then(admit)
    .expect(allHold and room.guestDelay == 2)

  run lateJoinUsesSavedDelayTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(start(Saved, 9, 0))
    .then(admit)
    .expect(allHold and room.guestDelay == 9)

  run soloUsesZeroDelayTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(start(Solo, 0, 0))
    .expect(allHold and room.hostDelay == 0)

  run savedZeroStaysAtZeroTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(start(Saved, 0, 9))
    .expect(allHold and room.hostDelay == 0)

  run fixedGuestKeepsTheOrdinaryDelayTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(start(AutoRollback, 9, 9))
    .then(admit)
    .expect(allHold and room.guestDelay == 9)

  run aRefreshDuringPlayChangesOnlyTheNextStartTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(start(AutoRollback, 6, 0))
    .then(refresh(false))
    .then(admit)
    .expect(allHold and room.guestDelay == 4)
    .then(endMatch)
    .then(start(AutoRollback, 6, 0))
    .then(admit)
    .expect(allHold and room.guestDelay == 6)

  run aProposalFromTheEndedMatchCannotBeUsedAgainTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(start(AutoRollback, 6, 0))
    .then(endMatch)
    .then(recommend(1, 4))
    .then(start(AutoRollback, 6, 0))
    .expect(allHold and room.hostDelay == 6)

  run theNextMatchCanUseFreshProbesTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(start(AutoRollback, 6, 0))
    .then(endMatch)
    .then(recommend(2, 5))
    .then(start(AutoRollback, 7, 0))
    .expect(allHold and room.hostDelay == 5)

  run invalidProposalFallsBackTest = init
    .then(refresh(true))
    .then(recommend(1, 12))
    .then(start(AutoRollback, 2, 0))
    .expect(allHold and room.hostDelay == 2)
}
