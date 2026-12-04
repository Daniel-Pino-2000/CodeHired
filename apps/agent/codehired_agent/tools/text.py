"""Job descriptions as plain text for the model.

Descriptions are written by third parties, so the model gets their words and nothing else: no
markup, no attributes, no link targets. The rules follow the API's sanitizer
(apps/api/src/utils/sanitize.ts, #9): the same tags are dropped along with everything inside them,
and every other tag disappears but keeps its text. Structure survives as line breaks and bullets.
"""

import re
from html.parser import HTMLParser

# Dropped with their content, as `nonTextTags` in sanitize.ts
NON_TEXT_TAGS = frozenset(
    {
        "script",
        "style",
        "textarea",
        "option",
        "noscript",
        "iframe",
        "object",
        "template",
        "svg",
        "math",
        "head",
        "title",
    }
)

# Tags that start a new line of text
BLOCK_TAGS = frozenset(
    {
        "p",
        "div",
        "br",
        "ul",
        "ol",
        "li",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "blockquote",
        "pre",
        "hr",
        "tr",
        "table",
        "section",
        "article",
    }
)

VOID_TAGS = frozenset({"br", "hr", "img", "input", "meta", "link", "area", "base", "col", "wbr"})


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        # Open non-text tags; text counts only when there are none
        self._skipping: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in NON_TEXT_TAGS and tag not in VOID_TAGS:
            self._skipping.append(tag)
            return
        if self._skipping:
            return
        if tag in BLOCK_TAGS:
            self.parts.append("\n")
        if tag == "li":
            self.parts.append("- ")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if not self._skipping and tag in BLOCK_TAGS:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in NON_TEXT_TAGS:
            if tag in self._skipping:
                # Close it and anything left open inside it
                del self._skipping[self._skipping.index(tag) :]
            return
        # A list item ends where the next one starts, so items stay on consecutive lines
        if not self._skipping and tag in BLOCK_TAGS and tag != "li":
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self._skipping:
            self.parts.append(data)


def html_to_text(html: str) -> str:
    parser = _TextExtractor()
    parser.feed(html)
    parser.close()
    return normalize_text("".join(parser.parts))


def normalize_text(text: str) -> str:
    """One space between words, at most one blank line between paragraphs."""
    lines = [re.sub(r"[ \t\f\v ]+", " ", line).strip() for line in text.splitlines()]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
