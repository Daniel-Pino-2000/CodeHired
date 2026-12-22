"""Statistics for the analysis (#288): robust summaries, bootstrap, Mann-Whitney, Kaplan-Meier."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd
from scipy import stats as sps

# Anything pandas can turn into a numeric Series
type Values = np.ndarray | pd.Series | Sequence[Any]


@dataclass
class Spread:
    n: int
    median: float
    q1: float
    q3: float

    @property
    def iqr(self) -> float:
        return self.q3 - self.q1


def spread(values: pd.Series | np.ndarray) -> Spread:
    """Median and quartiles of the non-missing values."""
    clean = pd.Series(values, dtype="float64").dropna().to_numpy()
    if clean.size == 0:
        return Spread(0, float("nan"), float("nan"), float("nan"))
    q1, median, q3 = np.percentile(clean, [25, 50, 75])
    return Spread(int(clean.size), float(median), float(q1), float(q3))


@dataclass
class MedianDifference:
    difference: float  # median(a) - median(b)
    low: float  # 95% bootstrap interval
    high: float

    @property
    def excludes_zero(self) -> bool:
        return self.low > 0 or self.high < 0


def bootstrap_median_difference(
    a: Values,
    b: Values,
    *,
    resamples: int = 5000,
    confidence: float = 0.95,
    seed: int = 288,
) -> MedianDifference:
    """Percentile bootstrap interval for median(a) - median(b), resampling each group on its own."""
    x = pd.Series(a, dtype="float64").dropna().to_numpy()
    y = pd.Series(b, dtype="float64").dropna().to_numpy()
    if x.size == 0 or y.size == 0:
        return MedianDifference(float("nan"), float("nan"), float("nan"))
    rng = np.random.default_rng(seed)
    medians_x = np.median(rng.choice(x, size=(resamples, x.size), replace=True), axis=1)
    medians_y = np.median(rng.choice(y, size=(resamples, y.size), replace=True), axis=1)
    differences = medians_x - medians_y
    tail = (1 - confidence) / 2 * 100
    low, high = np.percentile(differences, [tail, 100 - tail])
    return MedianDifference(float(np.median(x) - np.median(y)), float(low), float(high))


@dataclass
class MannWhitney:
    u: float
    p_value: float
    # Rank-biserial correlation, from -1 to 1: P(a > b) - P(a < b). Positive: a tends to be higher.
    # Rough guide: 0.1 small, 0.3 medium, 0.5 large.
    effect_size: float


def mann_whitney(a: Values, b: Values) -> MannWhitney:
    """Two-sided Mann-Whitney U test of a against b, with the rank-biserial effect size."""
    x = pd.Series(a, dtype="float64").dropna().to_numpy()
    y = pd.Series(b, dtype="float64").dropna().to_numpy()
    if x.size == 0 or y.size == 0:
        return MannWhitney(float("nan"), float("nan"), float("nan"))
    statistic, p_value = np.asarray(sps.mannwhitneyu(x, y, alternative="two-sided"), dtype=float)
    u = float(statistic)
    return MannWhitney(u, float(p_value), 2 * u / (x.size * y.size) - 1)


def holm(p_values: pd.Series) -> pd.Series:
    """Holm-Bonferroni adjusted p-values, for several tests read together."""
    p = p_values.astype("float64")
    valid = p.dropna().sort_values()
    m = len(valid)
    adjusted = np.maximum.accumulate([(m - i) * value for i, value in enumerate(valid)])
    out = pd.Series(np.nan, index=p.index, dtype="float64")
    out[valid.index] = np.minimum(adjusted, 1.0)
    return out


def kaplan_meier(durations: Values, closed: Values, entry: Values | None = None) -> pd.Series:
    """Survival curve S(t): the share of postings still listed t days after they were posted.

    `closed` is False for postings still open: their duration is how long they have been listed so
    far (right-censored), so they count as "still listed" up to then instead of being dropped.

    `entry` is the age (days since posted) at which a posting came under observation. A posting
    first seen when it was already 200 days old says nothing about days 0 to 200, and counting it
    there would make postings look longer-lived than they are (left truncation): it joins the risk
    set only from its entry age (delayed entry).
    """
    t = pd.Series(durations, dtype="float64").reset_index(drop=True)
    e = pd.Series(closed).reset_index(drop=True).astype(bool)
    start = (
        pd.Series(0.0, index=t.index)
        if entry is None
        else pd.Series(entry, dtype="float64").reset_index(drop=True).clip(lower=0)
    )
    frame = pd.DataFrame({"t": t, "e": e, "entry": start}).dropna()
    frame = frame[frame["entry"] <= frame["t"]]
    if frame.empty or not frame["e"].any():
        return pd.Series(dtype="float64", name="survival")
    times = np.sort(frame.loc[frame["e"], "t"].unique())
    entries = np.sort(frame["entry"].to_numpy())
    exits = np.sort(frame["t"].to_numpy())
    # At risk at t: entered at or before t, and not yet gone before t
    at_risk = np.searchsorted(entries, times, side="right") - np.searchsorted(exits, times)
    closed_times = np.sort(frame.loc[frame["e"], "t"].to_numpy())
    events = np.searchsorted(closed_times, times, side="right") - np.searchsorted(
        closed_times, times
    )
    survival = np.cumprod(1 - events / at_risk)
    return pd.Series(survival, index=times, name="survival")


def kaplan_meier_median(durations: Values, closed: Values, entry: Values | None = None) -> float:
    """The first age at which half the postings have closed; NaN if the curve never gets there."""
    curve = kaplan_meier(durations, closed, entry)
    reached = curve[curve <= 0.5]
    return float(reached.index[0]) if not reached.empty else float("nan")


@dataclass
class ShareChange:
    share_before: float
    share_after: float
    p_value: float

    @property
    def change_pp(self) -> float:
        return (self.share_after - self.share_before) * 100


def two_proportion_test(
    hits_before: int, n_before: int, hits_after: int, n_after: int
) -> ShareChange:
    """Did a share change between two samples? Chi-square test of the 2x2 table, no continuity
    correction (equivalent to the two-sided two-proportion z-test)."""
    if min(n_before, n_after) == 0:
        return ShareChange(float("nan"), float("nan"), float("nan"))
    before, after = hits_before / n_before, hits_after / n_after
    table = np.array(
        [[hits_before, n_before - hits_before], [hits_after, n_after - hits_after]], dtype=float
    )
    if (table.sum(axis=0) == 0).any():
        return ShareChange(before, after, 1.0)
    result = sps.chi2_contingency(table, correction=False)
    return ShareChange(before, after, float(np.asarray(result[1], dtype=float)))
