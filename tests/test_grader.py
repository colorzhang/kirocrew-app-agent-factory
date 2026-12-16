"""The grader's scoring and the spec's structural checks: what decides "done" and what a planner's spec must look like."""
from __future__ import annotations

import json

from factory.grader import parse_spec, score, validate_spec


def junit(*cases: str) -> bytes:
    return ('<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="9">'
            + "".join(cases) + "</testsuite></testsuites>").encode()


def case(file: str, name: str, inner: str = "", by_classname: bool = False) -> str:
    classname = file.removesuffix(".py").replace("/", ".")
    file_attr = "" if by_classname else f' file="{file}"'
    return f'<testcase classname="{classname}"{file_attr} name="{name}" time="0.01">{inner}</testcase>'


def test_a_feature_passes_only_when_every_case_of_its_file_passed():
    report = junit(
        case("acceptance/test_f001_signup.py", "test_ok"),
        case("acceptance/test_f001_signup.py", "test_also_ok[1]"),
        case("acceptance/test_f002_login.py", "test_ok"),
        case("acceptance/test_f002_login.py", "test_broken", '<failure message="assert 1 == 2">trace</failure>'),
        case("acceptance/test_f003_boards.py", "test_crashes", '<error message="fixture blew up">trace</error>'),
        case("acceptance/test_f004_cards.py", "test_skipped", '<skipped message="not yet"/>'),
        case("acceptance/test_f005_lists.py", "test_ok", by_classname=True),      # reports without a file attribute
        case("acceptance/test_helpers.py", "test_not_a_feature"),
        case("acceptance/test_f099_unknown.py", "test_ok"),                       # not in features.json: ignored
    )
    results, seen = score(report, ["F001", "F002", "F003", "F004", "F005", "F006"])
    assert results == {"F001": True, "F002": False, "F003": False, "F004": False, "F005": True, "F006": False}
    assert seen == {"F001": 2, "F002": 2, "F003": 1, "F004": 1, "F005": 1, "F006": 0}   # F006: no test ran -> not done


def test_an_unreadable_report_passes_nothing():
    results, _ = score(b"<testsuites><testsuite>", ["F001", "F002"])
    assert results == {"F001": False, "F002": False}


def spec_with(features: list[dict], factory: str = "setup: bun install\nstart: bun run src/index.ts\nhealth: /api/health\n",
              extra_files: tuple[str, ...] = ()):
    files = {"features.json": json.dumps(features).encode(), "factory.yaml": factory.encode()}
    for f in features:
        for t in f.get("tests", []):
            files.setdefault(t, b"def test_x(): assert False\n")
    for name in extra_files:
        files[name] = b""
    return parse_spec("abc123", files)


def feature(n: int, **over) -> dict:
    return {"id": f"F{n:03d}", "title": f"feature {n}", "category": "core", "depends_on": [],
            "tests": [f"acceptance/test_f{n:03d}_thing.py"], **over}


def test_a_well_formed_spec_has_no_problems():
    assert validate_spec(spec_with([feature(n) for n in range(1, 11)]), 8, 12) == []


def test_spec_problems_are_named():
    features = [feature(1), feature(3), feature(4, tests=["acceptance/test_f005_other.py"]), feature(5, tests=[]),
                feature(6, depends_on=["F042"])]
    spec = spec_with(features, factory="setup: make\n")
    del spec.files["acceptance/test_f003_thing.py"]
    problems = "\n".join(validate_spec(spec, 48, 75))
    assert "without gaps" in problems                              # F002 is missing
    assert "F003: test file acceptance/test_f003_thing.py does not exist" in problems
    assert "F004: test file 'acceptance/test_f005_other.py' must be acceptance/test_f004_<slug>.py" in problems
    assert "F005 lists no tests" in problems
    assert "F006 depends on unknown feature F042" in problems
    assert "expected between 48 and 75 features, found 5" in problems
    assert "factory.yaml needs a `start` entry" in problems and "factory.yaml needs a `health` entry" in problems
