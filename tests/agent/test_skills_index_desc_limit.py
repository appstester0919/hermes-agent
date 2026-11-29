"""``skills.index_desc_limit`` widens the skill-index description row and the skill_manage budget.

Backported from upstream PR #158291. The knob is profile-scoped: a profile that raises it sees
wider rows in its own system prompt, and ``skill_manage`` accepts descriptions up to the same
width. The default stays 60 so an unconfigured install's tools[] bytes never change.
"""

import time

from agent import prompt_builder as pb
from agent.skill_utils import (
    extract_skill_description,
    get_skill_desc_limit,
    is_skill_description_truncated_for_prompt,
    parse_frontmatter,
    SKILL_PROMPT_DESC_LIMIT,
)


LONG = ("Use when pulling index weights, options chains or risk factors from the shared market "
        "data API for a portfolio screen.")


def _write_skill(skills, name, description):
    path = skills / "devops" / name / "SKILL.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"---\nname: {name}\ndescription: {description}\n---\nBody.\n", encoding="utf-8")


def _home(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(pb, "get_disabled_skill_names", lambda *_: set())
    pb.clear_skills_system_prompt_cache(clear_snapshot=True)
    return tmp_path / "skills"


def test_default_limit_is_sixty_and_config_widens_it(tmp_path, monkeypatch):
    """Unset -> 60; a config value widens it; the floor and ceiling clamp it."""
    _home(tmp_path, monkeypatch)
    assert get_skill_desc_limit() == SKILL_PROMPT_DESC_LIMIT

    (tmp_path / "config.yaml").write_text("skills:\n  index_desc_limit: 200\n", encoding="utf-8")
    assert get_skill_desc_limit() == 200

    (tmp_path / "config.yaml").write_text("skills:\n  index_desc_limit: 5\n", encoding="utf-8")
    assert get_skill_desc_limit() == 60

    (tmp_path / "config.yaml").write_text("skills:\n  index_desc_limit: 5000\n", encoding="utf-8")
    assert get_skill_desc_limit() == 1024

    (tmp_path / "config.yaml").write_text("skills:\n  index_desc_limit: \"\u00b2\"\n", encoding="utf-8")
    assert get_skill_desc_limit() == 60


def test_description_is_clipped_at_the_configured_width(tmp_path, monkeypatch):
    """A description at most the limit is shown whole; a longer one is cut to limit-3 + '...'."""
    _home(tmp_path, monkeypatch)
    fm, _ = parse_frontmatter(f"---\ndescription: {LONG}\n---\n")
    assert is_skill_description_truncated_for_prompt(fm) is True
    assert extract_skill_description(fm) == LONG[:SKILL_PROMPT_DESC_LIMIT - 3] + "..."

    (tmp_path / "config.yaml").write_text("skills:\n  index_desc_limit: 200\n", encoding="utf-8")
    assert is_skill_description_truncated_for_prompt(fm) is False
    assert extract_skill_description(fm) == LONG


def _release_row(prompt: str) -> str:
    """The skill-index row for hermes-release (empty when the skill is absent)."""
    for line in prompt.splitlines():
        stripped = line.strip()
        if stripped.startswith("- hermes-release: "):
            return stripped
    return ""


def test_index_desc_limit_widens_the_index_and_rebuilds_a_stale_snapshot(tmp_path, monkeypatch):
    """A profile that widens its index sees the full description; flipping it back clips again
    even though no SKILL.md changed (the on-disk snapshot and LRU must not serve the old width)."""
    skills = _home(tmp_path, monkeypatch)
    _write_skill(skills, "hermes-release", LONG)

    def release_row(fresh_process: bool):
        if fresh_process:  # drop only the in-process LRU; the disk snapshot stays
            pb.clear_skills_system_prompt_cache()
        return _release_row(pb.build_skills_system_prompt())

    clipped = "- hermes-release: " + LONG[:SKILL_PROMPT_DESC_LIMIT - 3] + "..."
    assert release_row(False) == clipped

    (tmp_path / "config.yaml").write_text("skills:\n  index_desc_limit: 200\n", encoding="utf-8")
    assert release_row(False) == "- hermes-release: " + LONG  # LRU must not serve the old width

    (tmp_path / "config.yaml").write_text("skills:\n  index_desc_limit: 5\n", encoding="utf-8")  # below the floor: 60
    assert release_row(True) == clipped  # nor the disk snapshot

    (tmp_path / "config.yaml").write_text("skills:\n  index_desc_limit: \"\u00b2\"\n", encoding="utf-8")
    assert release_row(True) == clipped


def test_config_rewrite_is_not_served_from_a_stale_signature_cache(tmp_path, monkeypatch):
    """A same-size rewrite inside one filesystem tick leaves the stat signature unchanged, so the
    cached parse must be re-read instead of served stale (the width knob reads through it)."""
    _home(tmp_path, monkeypatch)
    config = tmp_path / "config.yaml"
    config.write_text("skills:\n  index_desc_limit: 200\n", encoding="utf-8")
    assert get_skill_desc_limit() == 200

    # Same byte length, same mtime tick: only the content differs.
    config.write_text("skills:\n  index_desc_limit: 300\n", encoding="utf-8")
    assert get_skill_desc_limit() == 300

    # Deterministic variant: force an identical cache key so the collision cannot be timed away.
    import utils

    real_signature = utils.file_signature
    frozen = time.time_ns()

    def frozen_signature(st):
        return (frozen, st.st_size, st.st_ino, st.st_ctime_ns)

    utils.file_signature = frozen_signature
    try:
        config.write_text("skills:\n  index_desc_limit: 400\n", encoding="utf-8")
        assert get_skill_desc_limit() == 400
        config.write_text("skills:\n  index_desc_limit: 500\n", encoding="utf-8")
        assert get_skill_desc_limit() == 500
    finally:
        utils.file_signature = real_signature
