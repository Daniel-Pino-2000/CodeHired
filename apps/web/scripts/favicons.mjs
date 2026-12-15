// Makes public/favicon.ico (16×16 and 32×32 PNGs inside) and public/apple-touch-icon.png (180×180,
// square and opaque: iOS rounds the corners) from public/favicon.svg. Run it again whenever the
// mark changes, then bump the ?v= in index.html. Needs Playwright's Chromium: `pnpm test:e2e:install`.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const publicPath = (name) => fileURLToPath(new URL(`../public/${name}`, import.meta.url))
const svg = readFileSync(publicPath('favicon.svg'), 'utf8')
// The iOS icon must fill the whole square, so drop the rounded corners
const squareSvg = svg.replace(/ rx="[^"]*"/, '')

const browser = await chromium.launch()
try {
  const render = async (source, size, transparent) => {
    const page = await browser.newPage({ viewport: { width: size, height: size } })
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${source}`,
    )
    const png = await page.screenshot({ omitBackground: transparent })
    await page.close()
    return png
  }

  const sizes = [16, 32]
  const pngs = []
  for (const size of sizes) pngs.push(await render(svg, size, true))

  // ICO container: header, one directory entry per image, then the PNG data
  const header = Buffer.alloc(6 + 16 * sizes.length)
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(sizes.length, 4)
  let offset = header.length
  sizes.forEach((size, i) => {
    const at = 6 + 16 * i
    header.writeUInt8(size, at) // width
    header.writeUInt8(size, at + 1) // height
    header.writeUInt16LE(1, at + 4) // colour planes
    header.writeUInt16LE(32, at + 6) // bits per pixel
    header.writeUInt32LE(pngs[i].length, at + 8)
    header.writeUInt32LE(offset, at + 12)
    offset += pngs[i].length
  })
  writeFileSync(publicPath('favicon.ico'), Buffer.concat([header, ...pngs]))
  console.log('Wrote public/favicon.ico')

  writeFileSync(publicPath('apple-touch-icon.png'), await render(squareSvg, 180, false))
  console.log('Wrote public/apple-touch-icon.png')
} finally {
  await browser.close()
}
