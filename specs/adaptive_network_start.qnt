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
    proposalUsed: bool,
    activeAtStart: bool,
    generationAtStart: int,
  }

  pure val noProposal = { generation: -1, delay: -1 }
  pure def supported(delay: int): bool = delay >= 1 and delay <= 9

  pure def eligible(s: Room, kind: Start): bool =
    kind == AutoRollback and s.active and s.generation == s.proposal.generation and supported(s.proposal.delay)

  var room: Room
  action init = room' = {
    generation: 0, active: false, proposal: noProposal,
    hostDelay: -1, guestDelay: -1, start: AutoRollback, ordinaryDelay: -1,
    proposalUsed: false, activeAtStart: false, generationAtStart: -1,
  }

  // Changes to the model, its activation, or the roster invalidate its
  // old proposal. During play this affects future starts only.
  action refresh(active: bool): bool = all {
    room.generation < 3,
    room' = room.with("generation", room.generation + 1).with("active", active),
  }

  action recommend(generation: int, delay: int): bool = all {
    room.hostDelay == -1, generation <= room.generation,
    room' = room.with("proposal", { generation: generation, delay: delay }),
  }

  action start(kind: Start, baseline: int): bool = all {
    room.hostDelay == -1,
    val useProposal = eligible(room, kind)
    room' = room.with("start", kind)
      .with("ordinaryDelay", baseline)
      .with("proposalUsed", useProposal)
      .with("activeAtStart", room.active)
      .with("generationAtStart", room.generation)
      .with("hostDelay", if (useProposal) room.proposal.delay else baseline),
  }

  // The joining or returning guest consumes the host's committed delay.
  // Its locally computed recommendation has no authority at this boundary.
  // A solo game's first join follows the existing rearm in engine_start.qnt.
  action admit = all {
    room.hostDelay >= 0, room.guestDelay == -1, room.start != Solo,
    room' = room.with("guestDelay", room.hostDelay),
  }

  action disconnect = all {
    room.guestDelay >= 0,
    room' = room.with("guestDelay", -1),
  }

  action step = any {
    nondet activate = Set(false, true).oneOf()
    refresh(activate),
    nondet generation = Set(0, 1, 2, 3).oneOf()
    nondet delay = Set(-1, 0, 1, 4, 9, 10, 12).oneOf()
    recommend(generation, delay),
    nondet kind = Set(AutoRollback, Manual, Saved, Solo, Classic).oneOf()
    nondet baseline = (if (kind == Solo) Set(0) else Set(1, 4, 9, 12)).oneOf()
    start(kind, baseline),
    admit,
    disconnect,
    room' = room,
  }

  val allHold = and {
    room.guestDelay >= 0 implies room.guestDelay == room.hostDelay,
    room.proposalUsed implies and {
      room.start == AutoRollback,
      room.activeAtStart,
      room.proposal.generation == room.generationAtStart,
      supported(room.proposal.delay),
      room.hostDelay == room.proposal.delay,
    },
    room.hostDelay >= 0 and not(room.proposalUsed) implies room.hostDelay == room.ordinaryDelay,
  }

  run freshProposalSurvivesDisableAndReplacementTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(start(AutoRollback, 2))
    .then(admit)
    .then(disconnect)
    .then(refresh(false))
    .then(admit)
    .expect(allHold and room.guestDelay == 4 and room.hostDelay == 4)

  run staleProposalFallsBackTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(refresh(true))
    .then(start(AutoRollback, 2))
    .then(admit)
    .expect(allHold and room.guestDelay == 2)

  run lateJoinUsesSavedDelayTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(start(Saved, 9))
    .then(admit)
    .expect(allHold and room.guestDelay == 9)

  run soloUsesZeroDelayTest = init
    .then(refresh(true))
    .then(recommend(1, 4))
    .then(start(Solo, 0))
    .expect(allHold and room.hostDelay == 0)

  run invalidProposalFallsBackTest = init
    .then(refresh(true))
    .then(recommend(1, 12))
    .then(start(AutoRollback, 2))
    .expect(allHold and room.hostDelay == 2)
}
