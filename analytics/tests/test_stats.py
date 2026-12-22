from __future__ import annotations

import math

import numpy as np
import pandas as pd

from stats import (
    bootstrap_median_difference,
    holm,
    kaplan_meier,
    kaplan_meier_median,
    mann_whitney,
    spread,
    two_proportion_test,
)


def test_spread() -> None:
    s = spread(pd.Series([1, 2, 3, 4, None]))
    assert (s.n, s.median, s.q1, s.q3, s.iqr) == (4, 2.5, 1.75, 3.25, 1.5)
    assert math.isnan(spread(pd.Series([], dtype=float)).median)


def test_bootstrap_interval_covers_a_real_difference() -> None:
    rng = np.random.default_rng(0)
    a, b = rng.normal(110, 10, 400), rng.normal(100, 10, 400)
    diff = bootstrap_median_difference(a, b)
    assert diff.low < 10 < diff.high
    assert diff.excludes_zero


def test_bootstrap_interval_includes_zero_for_the_same_population() -> None:
    rng = np.random.default_rng(1)
    diff = bootstrap_median_difference(rng.normal(100, 10, 300), rng.normal(100, 10, 300))
    assert not diff.excludes_zero


def test_mann_whitney_effect_size_sign_and_size() -> None:
    result = mann_whitney([5, 6, 7, 8], [1, 2, 3, 4])
    assert result.effect_size == 1.0  # every a is above every b
    assert mann_whitney([1, 2, 3, 4], [5, 6, 7, 8]).effect_size == -1.0
    assert result.p_value < 0.05


def test_holm() -> None:
    adjusted = holm(pd.Series([0.01, 0.04, 0.03, None], index=list("abcd")))
    assert adjusted["a"] == 0.03
    assert adjusted["c"] == 0.06
    assert adjusted["b"] == 0.06  # never below an earlier adjusted p
    assert math.isnan(adjusted["d"])


def test_kaplan_meier_counts_open_postings_as_censored() -> None:
    # Closed at 1, 2, 3 days; two still open after 10 days
    durations = [1, 2, 3, 10, 10]
    closed = [True, True, True, False, False]
    curve = kaplan_meier(durations, closed)
    assert curve.round(3).tolist() == [0.8, 0.6, 0.4]
    assert kaplan_meier_median(durations, closed) == 3
    # Dropping open postings would give a median of 2: biased short
    assert kaplan_meier_median([1, 2, 3], [True, True, True]) == 2
    assert math.isnan(kaplan_meier_median([5, 9], [False, False]))


def test_kaplan_meier_delayed_entry() -> None:
    # Three postings first seen at age 100 that close at 101, 102, 103, and one new posting still
    # open at 5 days. Without delayed entry the new one would sit in the risk set at ages 101+.
    durations = [101, 102, 103, 5]
    closed = [True, True, True, False]
    entry = [100, 100, 100, 0]
    curve = kaplan_meier(durations, closed, entry)
    assert curve.round(3).tolist() == [round(2 / 3, 3), round(1 / 3, 3), 0.0]
    assert kaplan_meier_median(durations, closed, entry) == 102
    # Ignoring entry puts the open posting at risk from 0 and changes nothing here (it left at 5),
    # but a long-open posting entering late must not count before its entry age
    late = kaplan_meier([10, 300], [True, False], [0, 200])
    assert late.tolist() == [0.0]


def test_two_proportion_test() -> None:
    same = two_proportion_test(50, 1000, 50, 1000)
    assert same.change_pp == 0
    assert same.p_value > 0.99
    rise = two_proportion_test(50, 1000, 100, 1000)
    assert round(rise.change_pp, 6) == 5.0
    assert rise.p_value < 0.001
    assert math.isnan(two_proportion_test(0, 0, 1, 10).p_value)
