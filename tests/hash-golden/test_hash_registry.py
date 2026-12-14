"""Golden tests for kn_hash_registry exports.

Each test loads the shared RDRAM fixture and asserts that the hash
registry returns the FNV-1a of the actual bytes at the field's offset.
A wrong address regresses the test immediately — long before a real
match ever runs against the new code.

Test runner: pytest tests/hash-golden/

The test exercises the registry through a minimal C harness compiled
to a native shared library (see build_native.sh)."""
from __future__ import annotations

import ctypes
import pathlib

LIB_PATH = pathlib.Path(__file__).parent / "build" / "libkn_hash_registry_test.so"


def fnv1a(data: bytes) -> int:
    """FNV-1a 32-bit. Mirrors kn_hash_fnv1a in C — used to compute
    expected hash values from fixture bytes in goldens."""
    h = 0x811c9dc5
    for b in data:
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


# The sudden-death copy of the battle state (0xA4EF8) is this far past the
# live one (0xA4D08); its fields are at the same offsets.
SUDDEN_DEATH_DISTANCE = 0xA4EF8 - 0xA4D08


def _load_lib():
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_stocks.argtypes = [ctypes.c_uint8, ctypes.c_int32]
    lib.kn_hash_stocks.restype = ctypes.c_uint32
    return lib


def test_kn_hash_stocks_matches_fixture_bytes(rdram_fixture):
    """For each player, kn_hash_stocks must equal FNV1a(byte at that
    player's stock_count offset). The actual byte values come from the
    fixture; the test asserts the C export reads from the right address."""
    lib = _load_lib()
    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))

    base = 0xA4D33  # KN_ADDR_LIVE_PLAYER_STOCKS_BASE
    stride = 0x74   # KN_PLAYER_STRIDE
    # The fixture is a two-player match in progress: P1 and P2 on 3 stocks.
    # The dormant copy at 0xA4F23 reads 0 for everyone.
    assert [rdram_fixture[(base + p * stride) ^ 3] for p in range(4)] == [3, 3, 0, 0]
    for p in range(4):
        off = base + p * stride
        # RDRAM is host-order 32-bit words: N64 byte A is at offset A ^ 3.
        # The live copy's byte, then the sudden-death copy's (0x1F0 on).
        observed = bytes([rdram_fixture[off ^ 3], rdram_fixture[(off + SUDDEN_DEATH_DISTANCE) ^ 3]])
        expected = fnv1a(observed)
        actual = lib.kn_hash_stocks(p, -1)
        assert actual == expected, (
            f"P{p+1} stocks @ 0x{off:X}: byte=0x{observed[0]:02x} "
            f"expected hash=0x{expected:08x} got 0x{actual:08x}"
        )


def test_kn_hash_stocks_invalid_player_returns_zero(rdram_fixture):
    """player_idx >= 4 must return 0 (defined behavior, not UB)."""
    lib = _load_lib()
    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))
    assert lib.kn_hash_stocks(4, -1) == 0
    assert lib.kn_hash_stocks(255, -1) == 0


def test_kn_hash_stocks_no_rdram_returns_zero():
    """When kn_get_rdram_ptr() returns NULL, hash must return 0."""
    lib = _load_lib()
    # Don't set RDRAM — accessor returns NULL.
    # (Reset by setting empty RDRAM for clean state.)
    lib.kn_test_set_rdram(b"", 0)
    assert lib.kn_hash_stocks(0, -1) == 0


def test_kn_hash_character_id_matches_fixture_bytes(rdram_fixture):
    """For each player, kn_hash_character_id must equal FNV1a of the
    4-byte char_id at the player's CSS struct offset."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_character_id.argtypes = [ctypes.c_uint8, ctypes.c_int32]
    lib.kn_hash_character_id.restype = ctypes.c_uint32

    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))

    base = 0x13BA88     # KN_ADDR_P1_CSS_BASE
    stride = 0xBC       # KN_CSS_STRIDE
    field_off = 0x48    # KN_CSS_OFF_CHAR_ID
    size = 4

    for p in range(4):
        off = base + p * stride + field_off
        observed = bytes(rdram_fixture[off:off + size])
        expected = fnv1a(observed)
        actual = lib.kn_hash_character_id(p, -1)
        assert actual == expected, (
            f"P{p+1} character_id @ 0x{off:X}: bytes={observed.hex()} "
            f"expected hash=0x{expected:08x} got 0x{actual:08x}"
        )


def test_kn_hash_css_cursor_matches_fixture_bytes(rdram_fixture):
    """For each player, kn_hash_css_cursor must equal FNV1a of the
    4-byte cursor_state at the player's CSS struct offset."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_css_cursor.argtypes = [ctypes.c_uint8, ctypes.c_int32]
    lib.kn_hash_css_cursor.restype = ctypes.c_uint32

    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))

    base = 0x13BA88     # KN_ADDR_P1_CSS_BASE
    stride = 0xBC       # KN_CSS_STRIDE
    field_off = 0x54    # KN_CSS_OFF_CURSOR_STATE
    size = 4

    for p in range(4):
        off = base + p * stride + field_off
        observed = bytes(rdram_fixture[off:off + size])
        expected = fnv1a(observed)
        actual = lib.kn_hash_css_cursor(p, -1)
        assert actual == expected, (
            f"P{p+1} css_cursor @ 0x{off:X}: bytes={observed.hex()} "
            f"expected hash=0x{expected:08x} got 0x{actual:08x}"
        )


def test_kn_hash_css_selected_matches_fixture_bytes(rdram_fixture):
    """For each player, kn_hash_css_selected must equal FNV1a of the
    4-byte selected_flag at the player's CSS struct offset."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_css_selected.argtypes = [ctypes.c_uint8, ctypes.c_int32]
    lib.kn_hash_css_selected.restype = ctypes.c_uint32

    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))

    base = 0x13BA88     # KN_ADDR_P1_CSS_BASE
    stride = 0xBC       # KN_CSS_STRIDE
    field_off = 0x58    # KN_CSS_OFF_SELECTED_FLAG
    size = 4

    for p in range(4):
        off = base + p * stride + field_off
        observed = bytes(rdram_fixture[off:off + size])
        expected = fnv1a(observed)
        actual = lib.kn_hash_css_selected(p, -1)
        assert actual == expected, (
            f"P{p+1} css_selected @ 0x{off:X}: bytes={observed.hex()} "
            f"expected hash=0x{expected:08x} got 0x{actual:08x}"
        )


def test_kn_hash_rng_matches_fixture_bytes(rdram_fixture):
    """kn_hash_rng must equal FNV1a of the 4-byte sSYUtilsRandomSeed."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_rng.argtypes = [ctypes.c_int32]
    lib.kn_hash_rng.restype = ctypes.c_uint32

    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))

    off = 0x03B940  # KN_ADDR_SY_UTILS_RANDOM_SEED
    size = 4
    observed = bytes(rdram_fixture[off:off + size])
    expected = fnv1a(observed)
    actual = lib.kn_hash_rng(-1)
    assert actual == expected, (
        f"rng @ 0x{off:X}: bytes={observed.hex()} "
        f"expected hash=0x{expected:08x} got 0x{actual:08x}"
    )


def test_kn_hash_match_phase_matches_fixture_bytes(rdram_fixture):
    """kn_hash_match_phase must equal FNV1a of the 1-byte scene_curr."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_match_phase.argtypes = [ctypes.c_int32]
    lib.kn_hash_match_phase.restype = ctypes.c_uint32

    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))

    off = 0xA4AD0  # KN_ADDR_SCENE_CURR
    # RDRAM is host-order 32-bit words: N64 byte A is at offset A ^ 3. The
    # fixture is mid-match, so the scene is nSCKindVSBattle (22).
    observed = bytes([rdram_fixture[off ^ 3]])
    assert observed[0] == 22
    expected = fnv1a(observed)
    actual = lib.kn_hash_match_phase(-1)
    assert actual == expected, (
        f"match_phase @ 0x{off:X}: bytes={observed.hex()} "
        f"expected hash=0x{expected:08x} got 0x{actual:08x}"
    )


def test_kn_hash_vs_battle_hdr_matches_fixture_bytes(rdram_fixture):
    """kn_hash_vs_battle_hdr must equal FNV1a of the 32-byte header of the
    live battle state at KN_ADDR_LIVE_BATTLE_HEADER."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_vs_battle_hdr.argtypes = [ctypes.c_int32]
    lib.kn_hash_vs_battle_hdr.restype = ctypes.c_uint32

    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))

    off = 0xA4D08  # KN_ADDR_LIVE_BATTLE_HEADER
    size = 32      # KN_SIZE_VS_BATTLE_HEADER
    # Both copies' headers, live first (kn_hash_registry.h, "Two copies").
    other = off + SUDDEN_DEATH_DISTANCE
    observed = bytes(rdram_fixture[off:off + size]) + bytes(rdram_fixture[other:other + size])
    expected = fnv1a(observed)
    actual = lib.kn_hash_vs_battle_hdr(-1)
    assert actual == expected, (
        f"vs_battle_hdr @ 0x{off:X}: bytes={observed.hex()} "
        f"expected hash=0x{expected:08x} got 0x{actual:08x}"
    )


def test_kn_hash_physics_motion_matches_fixture_bytes(rdram_fixture):
    """kn_hash_physics_motion must equal FNV1a of the 4 bytes at
    KN_ADDR_FT_MOTION_COUNT (gFTManagerMotionCount + StatUpdateCount)."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_physics_motion.argtypes = [ctypes.c_int32]
    lib.kn_hash_physics_motion.restype = ctypes.c_uint32

    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))

    off = 0x130D94  # KN_ADDR_FT_MOTION_COUNT
    size = 4
    observed = bytes(rdram_fixture[off:off + size])
    expected = fnv1a(observed)
    actual = lib.kn_hash_physics_motion(-1)
    assert actual == expected, (
        f"physics_motion @ 0x{off:X}: bytes={observed.hex()} "
        f"expected hash=0x{expected:08x} got 0x{actual:08x}"
    )


_FT_STRIDE = 0xB50
_FT_SLOTS = 4
_FT_SCALAR_SLICES = (
    (0x08, 4),   # fkind
    (0x0C, 4),   # team / player / detail_curr / detail_base
    (0x18, 4),   # player_num
    (0x24, 4),   # status_id
    (0x28, 4),   # motion_id
    (0x2C, 4),   # percent_damage
    (0x44, 4),   # lr facing
    (0x48, 48),  # physics velocities/momentum
    (0x80, 12),  # pos (Vec3f)
)
_FT_POINTER_OFFSETS = (0x00, 0x04, 0x78, 0x7C, 0xC0, 0x1B0, 0x400)


def _ft_rdram_off(rdram: bytes) -> int:
    n64_ptr = int.from_bytes(rdram[0x130D84:0x130D84 + 4], "little")
    assert n64_ptr != 0, "fixture FT alloc pointer is null"
    return n64_ptr & 0x00FFFFFF


def _expected_ft_scalar_hash(rdram: bytes) -> int:
    rdram_off = _ft_rdram_off(rdram)
    assert rdram_off + _FT_SLOTS * _FT_STRIDE <= len(rdram)
    buf = bytearray()
    any_active = False
    for slot in range(_FT_SLOTS):
        s_off = rdram_off + slot * _FT_STRIDE
        gobj_ptr = int.from_bytes(rdram[s_off + 0x04:s_off + 0x08], "little")
        if gobj_ptr == 0:
            continue
        any_active = True
        buf.append(slot)
        for off, size in _FT_SCALAR_SLICES:
            buf.extend(rdram[s_off + off:s_off + off + size])
    return fnv1a(bytes(buf)) if any_active else 0


def test_kn_hash_ft_buffer_matches_fixture_bytes(rdram_fixture, sudden_death_fixture):
    """ft_buffer reads sFTManagerStructsAllocBuf via pointer indirection at
    0x130D84 and hashes deterministic per-fighter scalars across 4 slots
    (stride 0xB50), skipping inactive slots (+0x04 == 0) and pointers."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_ft_buffer.argtypes = [ctypes.c_int32]
    lib.kn_hash_ft_buffer.restype = ctypes.c_uint32

    for fixture, expected_golden in (
        (rdram_fixture, 0x8C8E69A3),
        (sudden_death_fixture, 0xBB62F829),
    ):
        lib.kn_test_set_rdram(fixture, len(fixture))
        expected = _expected_ft_scalar_hash(fixture)
        actual = lib.kn_hash_ft_buffer(-1)
        assert expected == expected_golden, (
            f"expected scalar hash 0x{expected:08x} != golden 0x{expected_golden:08x}"
        )
        assert actual == expected, (
            f"ft_buffer @ rdram_off=0x{_ft_rdram_off(fixture):X}: "
            f"expected hash=0x{expected:08x} got 0x{actual:08x}"
        )


def test_kn_hash_ft_buffer_pointer_mutation_invariance(rdram_fixture):
    """Mutating pointer fields (+0x00, non-zero +0x04, +0x78, +0x7C, +0xC0,
    +0x1B0, +0x400) in any of the 4 fighter slots must NOT change kn_hash_ft_buffer."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_ft_buffer.argtypes = [ctypes.c_int32]
    lib.kn_hash_ft_buffer.restype = ctypes.c_uint32

    base = bytearray(rdram_fixture)
    rdram_off = _ft_rdram_off(base)
    for slot in range(_FT_SLOTS):
        s_off = rdram_off + slot * _FT_STRIDE
        if int.from_bytes(base[s_off + 0x04:s_off + 0x08], "little") == 0:
            base[s_off + 0x04:s_off + 0x08] = (0x80260000 + slot * 0x100).to_bytes(4, "little")

    lib.kn_test_set_rdram(bytes(base), len(base))
    baseline = lib.kn_hash_ft_buffer(-1)
    assert baseline != 0

    for slot in range(_FT_SLOTS):
        s_off = rdram_off + slot * _FT_STRIDE
        for ptr_off in _FT_POINTER_OFFSETS:
            mutated = bytearray(base)
            cur = int.from_bytes(mutated[s_off + ptr_off:s_off + ptr_off + 4], "little")
            new_val = (cur ^ 0x00012340) or 0x80271111
            mutated[s_off + ptr_off:s_off + ptr_off + 4] = new_val.to_bytes(4, "little")
            lib.kn_test_set_rdram(bytes(mutated), len(mutated))
            assert lib.kn_hash_ft_buffer(-1) == baseline, (
                f"pointer mutation at slot={slot} +0x{ptr_off:02X} altered ft_buffer hash"
            )


def test_kn_hash_ft_buffer_skips_inactive_slots_and_detects_scalar_mutations(rdram_fixture):
    """Inactive slots (+0x04 == 0, slots 2-3 in rdram_fixture) are ignored even
    if their scalar bytes change, while +0x2C (damage) mutations on active slots
    change the hash across all 4 slots."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_ft_buffer.argtypes = [ctypes.c_int32]
    lib.kn_hash_ft_buffer.restype = ctypes.c_uint32

    rdram_off = _ft_rdram_off(rdram_fixture)
    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))
    baseline = lib.kn_hash_ft_buffer(-1)

    for slot in (2, 3):
        s_off = rdram_off + slot * _FT_STRIDE
        assert int.from_bytes(rdram_fixture[s_off + 0x04:s_off + 0x08], "little") == 0
        mutated = bytearray(rdram_fixture)
        mutated[s_off + 0x2C] ^= 0xFF
        lib.kn_test_set_rdram(bytes(mutated), len(mutated))
        assert lib.kn_hash_ft_buffer(-1) == baseline, f"inactive slot {slot} was not skipped"

    all_active = bytearray(rdram_fixture)
    for slot in (2, 3):
        s_off = rdram_off + slot * _FT_STRIDE
        all_active[s_off + 0x04:s_off + 0x08] = (0x80260000 + slot * 0x100).to_bytes(4, "little")
    lib.kn_test_set_rdram(bytes(all_active), len(all_active))
    active_baseline = lib.kn_hash_ft_buffer(-1)

    for slot in range(_FT_SLOTS):
        s_off = rdram_off + slot * _FT_STRIDE
        mutated = bytearray(all_active)
        mutated[s_off + 0x2C] ^= 0x01
        lib.kn_test_set_rdram(bytes(mutated), len(mutated))
        assert lib.kn_hash_ft_buffer(-1) != active_baseline, (
            f"+0x2C damage mutation on active slot {slot} did not change ft_buffer hash"
        )


def test_kn_get_scene_curr_reads_the_scene_byte(rdram_fixture):
    """The fixture is mid-match: scene_curr is nSCKindVSBattle (22). Reading
    offset 0xA4AD0 without the ^3 byte swap returned 7, so the detector's
    phase gate never saw a battle or the character select."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_get_scene_curr.restype = ctypes.c_uint8
    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))
    assert lib.kn_get_scene_curr() == 22


def test_replay_rewrites_the_history_for_its_frames(rdram_fixture):
    """A frame's history entry is the hash from its latest simulation. The
    forward pass of a frame can run on a mispredicted input; the replay that
    corrects it must replace that frame's hash, or two healthy peers report
    different hashes for the same confirmed frame."""
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_hash_rng.argtypes = [ctypes.c_int32]
    lib.kn_hash_rng.restype = ctypes.c_uint32
    lib.kn_hash_registry_post_tick.argtypes = [ctypes.c_int32, ctypes.c_int]
    lib.kn_hash_on_replay_enter.argtypes = [ctypes.c_int32]
    lib.kn_hash_on_replay_exit.argtypes = [ctypes.c_int32]

    seed = 0x03B940  # KN_ADDR_SY_UTILS_RANDOM_SEED
    frame = 900_001  # a frame no other test in this process has written

    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))
    lib.kn_hash_registry_post_tick(frame, 0)
    mispredicted = lib.kn_hash_rng(frame)
    assert mispredicted == fnv1a(rdram_fixture[seed:seed + 4])

    corrected_rdram = bytearray(rdram_fixture)
    corrected_rdram[seed] ^= 0xFF
    lib.kn_test_set_rdram(bytes(corrected_rdram), len(corrected_rdram))
    lib.kn_hash_on_replay_enter(frame - 1)
    lib.kn_hash_registry_post_tick(frame, 1)
    lib.kn_hash_on_replay_exit(frame)

    corrected = lib.kn_hash_rng(frame)
    assert corrected == fnv1a(bytes(corrected_rdram[seed:seed + 4]))
    assert corrected != mispredicted


MAP_COUNT = 15
SSB64_MAP = [0xA4D33, 0x74, 0xA4AD0, 0xA4D08, 32, 0x03B940, 0x13BA88, 0xBC, 0x48, 0x54, 0x58, 0x130D94, 0x130D84, 4096, 0xA4EF8]


def _map_lib():
    lib = ctypes.CDLL(str(LIB_PATH))
    lib.kn_test_set_rdram.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    lib.kn_field_map_set.argtypes = [ctypes.POINTER(ctypes.c_uint32), ctypes.c_uint32]
    lib.kn_field_map_set.restype = ctypes.c_int
    lib.kn_field_map_count.restype = ctypes.c_uint32
    lib.kn_field_map_value.argtypes = [ctypes.c_uint32]
    lib.kn_field_map_value.restype = ctypes.c_uint32
    lib.kn_hash_rng.argtypes = [ctypes.c_int32]
    lib.kn_hash_rng.restype = ctypes.c_uint32
    lib.kn_hash_registry_post_tick.argtypes = [ctypes.c_int32, ctypes.c_int]
    return lib


def _set_map(lib, values):
    return lib.kn_field_map_set((ctypes.c_uint32 * len(values))(*values), len(values))


def test_the_built_in_address_map_is_ssb64_us():
    """web/src/address-maps.ts carries the same numbers for SSB64 US; the
    TypeScript test compares its packed map with this list."""
    lib = _map_lib()
    assert _set_map(lib, SSB64_MAP) == 1
    assert lib.kn_field_map_count() == MAP_COUNT
    assert [lib.kn_field_map_value(i) for i in range(MAP_COUNT)] == SSB64_MAP
    assert lib.kn_field_map_value(MAP_COUNT) == 0xFFFFFFFF


def test_an_installed_map_moves_the_field_and_clears_the_history(rdram_fixture):
    lib = _map_lib()
    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))
    assert _set_map(lib, SSB64_MAP) == 1
    frame = 900_100
    lib.kn_hash_registry_post_tick(frame, 0)
    assert lib.kn_hash_rng(frame) == fnv1a(rdram_fixture[0x03B940:0x03B944])

    moved = list(SSB64_MAP)
    moved[5] = 0x03B944  # KN_MAP_RNG_SEED
    assert _set_map(lib, moved) == 1
    # A hash taken under the old map is of other memory: it is gone.
    assert lib.kn_hash_rng(frame) == 0
    assert lib.kn_hash_rng(-1) == fnv1a(rdram_fixture[0x03B944:0x03B948])
    assert _set_map(lib, SSB64_MAP) == 1


def test_a_map_that_does_not_fit_is_refused():
    lib = _map_lib()
    assert _set_map(lib, SSB64_MAP) == 1
    assert _set_map(lib, SSB64_MAP[:-1]) == 0
    outside_rdram = list(SSB64_MAP)
    outside_rdram[2] = 0x800000
    assert _set_map(lib, outside_rdram) == 0
    huge_stride = list(SSB64_MAP)
    huge_stride[1] = 0x10000
    assert _set_map(lib, huge_stride) == 0
    empty_header = list(SSB64_MAP)
    empty_header[4] = 0
    assert _set_map(lib, empty_header) == 0
    # A refused map changes nothing.
    assert [lib.kn_field_map_value(i) for i in range(MAP_COUNT)] == SSB64_MAP


def test_the_map_names_the_battle_state_the_match_runs_from(rdram_fixture):
    """SSB64 has two copies of the battle state. The game's own pointer
    (gSCManagerBattleState, 0x800A50E8) names the one in use; in this dump of
    a match in progress that is 0x800A4D08, whose status byte (+0x11) reads 1.
    The copy at 0x800A4EF8, which the map used to name, is dormant: status 0."""
    import struct

    def n64_byte(address):
        return rdram_fixture[address ^ 3]

    live = SSB64_MAP[3]
    (pointer,) = struct.unpack("<I", rdram_fixture[0xA50E8:0xA50EC])
    assert pointer == 0x80000000 | live
    assert n64_byte(live + 0x11) == 1
    assert n64_byte(0xA4EF8 + 0x11) == 0
    assert [n64_byte(0xA4F23 + p * 0x74) for p in range(4)] == [0, 0, 0, 0]


def test_a_map_without_a_sudden_death_copy_hashes_the_live_one_alone(rdram_fixture):
    """With the sudden-death entry 0 (a ROM with one copy), the stocks and
    header fields are the live copy's bytes alone."""
    lib = _load_lib()
    lib.kn_hash_vs_battle_hdr.argtypes = [ctypes.c_int32]
    lib.kn_hash_vs_battle_hdr.restype = ctypes.c_uint32
    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))
    one_copy = list(SSB64_MAP)
    one_copy[-1] = 0
    try:
        assert _set_map(lib, one_copy) == 1
        assert lib.kn_hash_stocks(0, -1) == fnv1a(bytes([rdram_fixture[0xA4D33 ^ 3]]))
        assert lib.kn_hash_vs_battle_hdr(-1) == fnv1a(rdram_fixture[0xA4D08:0xA4D08 + 32])
    finally:
        assert _set_map(lib, SSB64_MAP) == 1


def test_a_map_whose_stock_counts_come_before_the_header_is_refused_with_a_second_copy():
    lib = _load_lib()
    early_stocks = list(SSB64_MAP)
    early_stocks[0] = 0xA4D00
    assert _set_map(lib, early_stocks) == 0
    early_stocks[-1] = 0
    assert _set_map(lib, early_stocks) == 1
    assert _set_map(lib, SSB64_MAP) == 1


def test_in_a_sudden_death_the_game_runs_from_the_second_copy(sudden_death_fixture):
    """The dump of a real sudden death: the game's own pointer names the
    second copy, and that copy is the one under way."""
    import struct

    def n64_byte(address):
        return sudden_death_fixture[address ^ 3]

    (pointer,) = struct.unpack("<I", sudden_death_fixture[0xA50E8:0xA50EC])
    assert pointer == 0x80000000 | 0xA4EF8
    assert n64_byte(0xA4AD0) == 22            # still the battle scene
    assert n64_byte(0xA4EF8 + 0x11) == 1      # the second copy is under way
    assert n64_byte(0xA4EF8 + 0x03) == 2      # with stock rules
    assert n64_byte(0xA4D08 + 0x11) == 7      # the live copy has finished


def test_a_stock_count_that_differs_only_in_the_sudden_death_copy_changes_the_field(sudden_death_fixture):
    """In a sudden death the game runs from the second copy; a divergence
    there must change the stocks and header hashes."""
    lib = _load_lib()
    lib.kn_hash_vs_battle_hdr.argtypes = [ctypes.c_int32]
    lib.kn_hash_vs_battle_hdr.restype = ctypes.c_uint32
    rdram_fixture = sudden_death_fixture
    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))
    before = [lib.kn_hash_stocks(p, -1) for p in range(4)]
    header_before = lib.kn_hash_vs_battle_hdr(-1)
    changed = bytearray(rdram_fixture)
    changed[(0xA4F23 + 0x74) ^ 3] ^= 1   # P2's stock count, sudden-death copy
    changed[(0xA4EF8 + 0x11) ^ 3] ^= 1   # its game_status
    lib.kn_test_set_rdram(bytes(changed), len(changed))
    try:
        after = [lib.kn_hash_stocks(p, -1) for p in range(4)]
        assert after[0] == before[0] and after[2:] == before[2:]
        assert after[1] != before[1]
        assert lib.kn_hash_vs_battle_hdr(-1) != header_before
    finally:
        lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))


def test_empty_ring_slots_have_frame_minus_one(rdram_fixture):
    """M3: unpopulated ring slots must have frame == -1 (0xFFFFFFFF), not 0."""
    lib = _map_lib()
    lib.kn_hash_history_rng.argtypes = [ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32)]
    lib.kn_hash_history_rng.restype = ctypes.c_size_t
    lib.kn_test_set_rdram(rdram_fixture, len(rdram_fixture))
    # Reset rings via kn_field_map_set
    assert _set_map(lib, SSB64_MAP) == 1
    out = (ctypes.c_uint32 * 8)()
    n = lib.kn_hash_history_rng(4, out)
    assert n == 4
    for i in range(4):
        assert out[i * 2] == 0xFFFFFFFF
        assert out[i * 2 + 1] == 0
    # Frame 0 was never recorded, so querying frame 0 must return 0.
    assert lib.kn_hash_rng(0) == 0
