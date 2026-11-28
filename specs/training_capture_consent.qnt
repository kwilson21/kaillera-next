// An R2 write can finish after its authorization changes. Publication means
// making the object visible through the dataset index, not writing its bytes.
module training_capture_consent {
  const RECHECK_ON_PUBLICATION: bool

  type Grant = { player: int, revision: int }
  type Chunk = {
    matchId: int,
    rosterVersion: int,
    slot: int,
    player: int,
    socketVersion: int,
    paired: bool,
    subjects: Set[Grant],
  }

  var s: {
    matchId: int,
    rosterVersion: int,
    players: int -> int,
    sockets: int -> int,
    revision: int,
    grants: Set[Grant],
    pending: Set[Chunk],
    published: Set[Chunk],
    unauthorizedPublication: bool,
  }

  action init = s' = {
    matchId: 1,
    rosterVersion: 0,
    players: Map(0 -> 1, 1 -> 2),
    sockets: Map(0 -> 0, 1 -> 0),
    revision: 0,
    grants: Set(),
    pending: Set(),
    published: Set(),
    unauthorizedPublication: false,
  }

  pure def grantHolders(grants: Set[Grant]): Set[int] = grants.map(g => g.player)

  pure def authorize(
    chunk: Chunk,
    matchId: int,
    rosterVersion: int,
    players: int -> int,
    sockets: int -> int,
    grants: Set[Grant],
  ): bool = all {
    chunk.matchId == matchId,
    players.get(chunk.slot) == chunk.player,
    sockets.get(chunk.slot) == chunk.socketVersion,
    chunk.subjects.subseteq(grants),
    if (chunk.paired)
      chunk.rosterVersion == rosterVersion and grantHolders(chunk.subjects) == Set(players.get(0), players.get(1))
    else
      grantHolders(chunk.subjects) == Set(chunk.player),
  }

  action share(player: int): bool = all {
    not(grantHolders(s.grants).contains(player)),
    val revision = s.revision + 1
    s' = s.with("revision", revision).with("grants", s.grants.union(Set({player: player, revision: revision}))),
  }

  action withdraw(player: int): bool = all {
    grantHolders(s.grants).contains(player),
    s' = s.with("grants", s.grants.filter(grant => grant.player != player)),
  }

  action replaceGuest(player: int): bool = all {
    player != s.players.get(1),
    s' = s
      .with("players", s.players.put(1, player))
      .with("rosterVersion", s.rosterVersion + 1)
      .with("sockets", s.sockets.put(1, s.sockets.get(1) + 1)),
  }

  action reconnect(slot: int): bool =
    s' = s.with("sockets", s.sockets.put(slot, s.sockets.get(slot) + 1))

  action rematch = s' = s.with("matchId", s.matchId + 1)

  action begin(slot: int, paired: bool): bool = all {
    s.pending == Set(),
    val player = s.players.get(slot)
    val members = if (paired) Set(player, s.players.get(1 - slot)) else Set(player)
    val chunk = {
      matchId: s.matchId,
      rosterVersion: s.rosterVersion,
      slot: slot,
      player: player,
      socketVersion: s.sockets.get(slot),
      paired: paired,
      subjects: s.grants.filter(grant => members.contains(grant.player)),
    }
    val allowed = authorize(chunk, s.matchId, s.rosterVersion, s.players, s.sockets, s.grants)
    s' = s.with("pending", if (allowed) Set(chunk) else Set()),
  }

  action finish = all {
    s.pending != Set(),
    val allowed = s.pending.filter(
      chunk => authorize(chunk, s.matchId, s.rosterVersion, s.players, s.sockets, s.grants)
    )
    val accepted = if (RECHECK_ON_PUBLICATION) allowed else s.pending
    s' = s
      .with("pending", Set())
      .with("published", s.published.union(accepted))
      .with("unauthorizedPublication", s.unauthorizedPublication or not(accepted.subseteq(allowed))),
  }

  action step = {
    nondet player = Set(1, 2, 3).oneOf()
    nondet guest = Set(2, 3).oneOf()
    nondet slot = Set(0, 1).oneOf()
    nondet paired = Bool.oneOf()
    any { share(player), withdraw(player), replaceGuest(guest), reconnect(slot), rematch, begin(slot, paired), finish }
  }

  val exportable = s.published.filter(chunk => chunk.subjects.subseteq(s.grants))
  val everyPublicationIsAuthorized = not(s.unauthorizedPublication)

  run defaultsOffTest = init.then(begin(0, false)).expect(s.pending == Set())

  run mixedConsentTest = init.then(share(1)).then(begin(0, true)).expect(s.pending == Set())
    .then(begin(0, false)).then(finish).expect(exportable.size() == 1)

  run pairedCaptureTest = init.then(share(1)).then(share(2)).then(begin(1, true)).then(finish)
    .expect(exportable.size() == 1)

  run withdrawalDuringWriteTest = init.then(share(1)).then(begin(0, false)).then(withdraw(1)).then(finish)
    .expect(everyPublicationIsAuthorized == RECHECK_ON_PUBLICATION and exportable == Set())

  run renewalCannotReviveAChunkTest = init.then(share(1)).then(begin(0, false)).then(withdraw(1)).then(share(1))
    .then(finish).expect(everyPublicationIsAuthorized == RECHECK_ON_PUBLICATION and exportable == Set())

  run withdrawalExcludesPairedCaptureTest = init.then(share(1)).then(share(2)).then(begin(0, true)).then(finish)
    .then(withdraw(2)).then(share(2)).expect(s.published.size() == 1 and exportable == Set())

  run seatChangeDuringWriteTest = init.then(share(1)).then(share(2)).then(begin(0, true)).then(replaceGuest(3))
    .then(finish).expect(everyPublicationIsAuthorized == RECHECK_ON_PUBLICATION)

  run aReusedSeatCannotPublishTheOldPlayersWriteTest = init.then(share(2)).then(begin(1, false)).then(replaceGuest(3))
    .then(finish).expect(everyPublicationIsAuthorized == RECHECK_ON_PUBLICATION)

  run anUnrelatedSeatChangePreservesOwnerCaptureTest = init.then(share(1)).then(begin(0, false)).then(replaceGuest(3))
    .then(finish).expect(exportable.size() == 1 and everyPublicationIsAuthorized)

  run newSocketCannotPublishAnOldWriteTest = init.then(share(1)).then(begin(0, false)).then(reconnect(0)).then(finish)
    .expect(everyPublicationIsAuthorized == RECHECK_ON_PUBLICATION)

  run rematchCannotPublishAnOldWriteTest = init.then(share(1)).then(begin(0, false)).then(rematch).then(finish)
    .expect(everyPublicationIsAuthorized == RECHECK_ON_PUBLICATION)
}

module training_capture_consent_check_at_begin {
  import training_capture_consent(RECHECK_ON_PUBLICATION = false).*
}

module training_capture_consent_fixed {
  import training_capture_consent(RECHECK_ON_PUBLICATION = true).*
}

// A receipt belongs to the same authenticated player for the entire match,
// even while that player's socket is absent from the live roster.
module training_receipt_owner {
  const KEEP_OWNER: bool
  type Binding = { player: int, receipt: int }
  var s: { connected: Set[int], accepted: Set[Binding] }

  action init = s' = { connected: Set(0, 1), accepted: Set() }

  action attach(player: int, receipt: int): bool = all {
    s.connected.contains(player),
    val other = s.accepted.filter(binding => binding.receipt == receipt and binding.player != player)
    val blocks = other.exists(binding => KEEP_OWNER or s.connected.contains(binding.player))
    s' = if (blocks) s else s.with("accepted", s.accepted.union(Set({ player: player, receipt: receipt }))),
  }

  action disconnect(player: int): bool = s' = s.with("connected", s.connected.exclude(Set(player)))
  action reconnect(player: int): bool = s' = s.with("connected", s.connected.union(Set(player)))

  action step = {
    nondet player = Set(0, 1).oneOf()
    nondet receipt = Set(0, 1).oneOf()
    any { attach(player, receipt), disconnect(player), reconnect(player), init }
  }

  val oneOwnerPerReceipt = s.accepted.forall(
    a => s.accepted.forall(b => a.receipt != b.receipt or a.player == b.player)
  )

  run anotherSeatCannotTakeAnAbsentPlayersReceiptTest = init.then(attach(0, 0)).then(disconnect(0)).then(attach(1, 0))
    .expect(oneOwnerPerReceipt == KEEP_OWNER)

  run returningPlayerCanRebindTheirReceiptTest = init.then(attach(0, 0)).then(disconnect(0)).then(reconnect(0))
    .then(attach(0, 0)).expect(oneOwnerPerReceipt and s.accepted == Set({player: 0, receipt: 0}))
}

module training_receipt_owner_live_sockets {
  import training_receipt_owner(KEEP_OWNER = false).*
}

module training_receipt_owner_fixed {
  import training_receipt_owner(KEEP_OWNER = true).*
}
