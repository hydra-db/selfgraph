from pathlib import Path


def test_a_test_runs_with_a_home_inside_the_temporary_directory(tmp_path_factory):
    home = Path.home().resolve()
    assert home.is_relative_to(tmp_path_factory.getbasetemp().resolve())
    assert not any(home.iterdir())
