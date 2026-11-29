// The index reserves bytes before R2 can receive them. A zero-byte fence
// prevents a delayed create-only PUT from restoring a swept trace.
module training_storage {
  const FENCE_REMOVAL: bool
  pure val sizes = Map(0 -> 2, 1 -> 3, 2 -> 4)
  pure val capacity = 5
  pure def total(ids: Set[int]): int = ids.fold(0, (bytes, key) => bytes + sizes.get(key))

  var s: {
    used: Set[int],
    reserved: Set[int],
    submitted: Set[int],
    objects: Set[int],
    reaping: Set[int],
    markers: Set[int],
    ready: Set[int],
  }

  action init = s' = {
    used: Set(), reserved: Set(), submitted: Set(), objects: Set(), reaping: Set(), markers: Set(), ready: Set(),
  }

  action reserve(key: int): bool = all {
    not(s.used.contains(key)) and total(s.reserved) + sizes.get(key) <= capacity,
    s' = s.with("used", s.used.union(Set(key))).with("reserved", s.reserved.union(Set(key))),
  }

  action send(key: int): bool = all {
    s.reserved.contains(key) and not(s.reaping.contains(key)) and not(s.ready.contains(key)),
    s' = s.with("submitted", s.submitted.union(Set(key))),
  }

  action writeArrives(key: int): bool = all {
    s.submitted.contains(key),
    val landed = if (s.markers.contains(key)) s.objects else s.objects.union(Set(key))
    s' = s.with("submitted", s.submitted.exclude(Set(key))).with("objects", landed),
  }

  action publish(key: int): bool = all {
    s.reserved.contains(key) and s.objects.contains(key) and not(s.reaping.contains(key)),
    s' = s.with("ready", s.ready.union(Set(key))),
  }

  action retire(key: int): bool = all {
    s.reserved.contains(key),
    s' = s.with("reaping", s.reaping.union(Set(key))).with("ready", s.ready.exclude(Set(key))),
  }

  action erase(key: int): bool = all {
    s.reaping.contains(key),
    s' = s.with("objects", s.objects.exclude(Set(key)))
      .with("markers", if (FENCE_REMOVAL) s.markers.union(Set(key)) else s.markers),
  }

  action free(key: int): bool = all {
    s.reaping.contains(key) and not(s.objects.contains(key)),
    if (FENCE_REMOVAL) s.markers.contains(key) else true,
    s' = s.with("reserved", s.reserved.exclude(Set(key))).with("reaping", s.reaping.exclude(Set(key))),
  }

  action step = {
    nondet key = sizes.keys().oneOf()
    any { reserve(key), send(key), writeArrives(key), publish(key), retire(key), erase(key), free(key) }
  }

  val allHold = all {
    s.objects.subseteq(s.reserved),
    total(s.reserved) <= capacity,
    s.ready.subseteq(s.objects),
    s.ready.intersect(s.reaping) == Set(),
  }

  run publishedBytesStillCountTest = init.then(reserve(2)).then(send(2)).then(writeArrives(2)).then(publish(2))
    .expect(s.ready == Set(2) and total(s.reserved) == 4)

  run lostDeleteResponseDoesNotReleaseBudgetTest = init.then(reserve(2)).then(send(2)).then(writeArrives(2))
    .then(retire(2)).then(erase(2)).expect(s.ready == Set() and total(s.reserved) == 4)
    .then(erase(2)).then(free(2)).expect(total(s.reserved) == 0)

  run aLatePutCannotRestoreRemovedBytesTest = init.then(reserve(2)).then(send(2)).then(retire(2))
    .then(erase(2)).then(free(2)).then(reserve(0)).then(writeArrives(2))
    .expect(allHold == FENCE_REMOVAL)
}

module training_storage_without_fence {
  import training_storage(FENCE_REMOVAL = false).*
}

module training_storage_fixed {
  import training_storage(FENCE_REMOVAL = true).*
}
