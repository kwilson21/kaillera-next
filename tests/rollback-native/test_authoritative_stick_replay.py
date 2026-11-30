import pytest
from stick_scenarios import replay_axis


@pytest.mark.parametrize("axis,held,authored", [(1, 36, 37), (2, -36, -37), (3, 0, 1), (4, 0, -1)])
def test_settled_remote_stick_matches_authoritative_input(lib, axis, held, authored):
    assert replay_axis(lib, axis, held, authored) == authored
