"""Chart style for the notebook: one look for every figure (#288).

Static PNGs, light mode. Categorical slots follow a validated colorblind-safe order; a single series
always uses slot 1. Text stays in neutral inks, grids are recessive, and values sit on the bars so
no chart relies on color alone.
"""

from __future__ import annotations

from collections.abc import Callable

import matplotlib as mpl
import matplotlib.pyplot as plt
import pandas as pd
from cycler import cycler
from matplotlib.axes import Axes
from matplotlib.figure import Figure

SERIES = ["#257de0", "#f47230", "#00b894"]  # first three validated slots: blue, orange, aqua
MUTED = "#c4c4c4"
TEXT = "#191919"
TEXT_SECONDARY = "#666666"
GRID = "#e6e6e6"


def use_style() -> None:
    mpl.rcParams.update(
        {
            "figure.dpi": 110,
            "figure.facecolor": "white",
            "axes.facecolor": "white",
            "axes.edgecolor": GRID,
            "axes.labelcolor": TEXT_SECONDARY,
            "axes.titlecolor": TEXT,
            "axes.titlesize": 12,
            "axes.titleweight": "bold",
            "axes.titlelocation": "left",
            "axes.spines.top": False,
            "axes.spines.right": False,
            "axes.grid": True,
            "axes.axisbelow": True,
            "grid.color": GRID,
            "grid.linewidth": 0.8,
            "xtick.color": TEXT_SECONDARY,
            "ytick.color": TEXT_SECONDARY,
            "text.color": TEXT,
            "font.size": 10,
            "lines.linewidth": 2,
            "axes.prop_cycle": cycler(color=SERIES),
            "legend.frameon": False,
        }
    )


def money(value: float) -> str:
    return f"${value / 1000:,.0f}k"


def percent(value: float, digits: int = 0) -> str:
    return f"{value * 100:.{digits}f}%"


def barh(
    values: pd.Series,
    *,
    title: str,
    xlabel: str,
    fmt: Callable[[float], str] = lambda v: f"{v:,.0f}",
    note: str | None = None,
    highlight: set[str] | None = None,
    height: float | None = None,
) -> tuple[Figure, Axes]:
    """Horizontal bars, largest on top, each labelled with its value."""
    ordered = values.iloc[::-1]
    fig, ax = plt.subplots(figsize=(8, height or max(2.5, 0.32 * len(values) + 1)))
    colors = [
        SERIES[0] if highlight is None or str(k) in highlight else MUTED for k in ordered.index
    ]
    bars = ax.barh([str(k) for k in ordered.index], ordered.to_numpy(), color=colors, height=0.7)
    for bar, value in zip(bars, ordered.to_numpy(), strict=True):
        ax.annotate(
            fmt(float(value)),
            (bar.get_width(), bar.get_y() + bar.get_height() / 2),
            xytext=(4, 0),
            textcoords="offset points",
            va="center",
            fontsize=9,
            color=TEXT,
        )
    ax.grid(axis="y", visible=False)
    ax.set_title(title)
    ax.set_xlabel(xlabel)
    ax.margins(x=0.12)
    if note:
        add_note(fig, note)
    fig.tight_layout()
    return fig, ax


def add_note(fig: Figure, note: str) -> None:
    """A source or coverage line under the chart."""
    fig.text(0.01, -0.02, note, fontsize=8.5, color=TEXT_SECONDARY, ha="left", va="top", wrap=True)
