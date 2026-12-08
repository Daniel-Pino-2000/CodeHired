import { useEffect } from 'react'

// The description and link-preview tags index.html starts with, by selector
const TAGS = {
  description: 'meta[name="description"]',
  ogTitle: 'meta[property="og:title"]',
  ogDescription: 'meta[property="og:description"]',
  ogUrl: 'meta[property="og:url"]',
  twitterTitle: 'meta[name="twitter:title"]',
  twitterDescription: 'meta[name="twitter:description"]'
} as const

// Sets the content of index.html's tag, and returns what it was so it can be put back
function setContent (selector: string, content: string) {
  const tag = document.head.querySelector<HTMLMetaElement>(selector)
  if (!tag) return () => {}
  const previous = tag.content
  tag.content = content
  return () => { tag.content = previous }
}

// A page's title and description (#3). React 19 hoists <title> into <head>. The description and
// the Open Graph and Twitter tags already exist in index.html (crawlers that don't run JavaScript
// read those), so they are updated in place instead of added twice, and put back on unmount.
export function PageMeta ({ title, description }: { title: string, description: string }) {
  useEffect(() => {
    const url = `${window.location.origin}${window.location.pathname}`
    const restore = [
      setContent(TAGS.description, description),
      setContent(TAGS.ogTitle, title),
      setContent(TAGS.ogDescription, description),
      setContent(TAGS.ogUrl, url),
      setContent(TAGS.twitterTitle, title),
      setContent(TAGS.twitterDescription, description)
    ]
    return () => restore.reverse().forEach((put) => put())
  }, [title, description])

  return <title>{title}</title>
}
