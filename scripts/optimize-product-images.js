/**
 * Turns oversized product photos in Sanity into light WebP images framed the
 * way the frontend expects (see lib/sanity-image.js): a 16:9 canvas with the
 * product centred and plenty of room around it. The frontend crops 1.5–1.7×
 * into the centre, so tightly cropped uploads would otherwise get cut off.
 *
 * For each cut-out (transparent) product image larger than 1920px and not WebP yet:
 *   1. download it (scaled down by the Sanity CDN),
 *   2. trim the empty/transparent border,
 *   3. fit the product into a centred box on a transparent 3840×2160 canvas,
 *   4. encode as WebP, upload it and point the product to it (drafts are patched separately).
 * The old asset is left in Sanity, so a change can be undone in the Studio.
 *
 * Run with:
 *   node scripts/optimize-product-images.js            # dry run, writes previews to ./tmp/product-images
 *   node scripts/optimize-product-images.js --apply    # upload and patch products
 *   node scripts/optimize-product-images.js --only "Salmon,Brie"
 */

import { createClient } from '@sanity/client'
import { config } from 'dotenv'
import sharp from 'sharp'
import { mkdir, writeFile } from 'fs/promises'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const __dirname = dirname(fileURLToPath(import.meta.url))
config({ path: join(__dirname, '..', '.env.local') })

const APPLY = process.argv.includes('--apply')
const onlyArg = process.argv[process.argv.indexOf('--only') + 1]
const ONLY = process.argv.includes('--only') ? onlyArg.split(',').map((s) => s.trim()) : null

const CANVAS = { width: 3840, height: 2160 }
// Box the trimmed product is fitted into. In the tightest crop the app uses
// (order lines: 4:3 at 1.7× zoom) this leaves a margin around the product.
const BOX = { width: 1400, height: 1000 }
const SOURCE_WIDTH = 3000
const OUT_DIR = join(__dirname, '..', 'tmp', 'product-images')

const client = createClient({
  projectId: process.env.NEXT_PUBLIC_SANITY_PROJECT_ID,
  dataset: process.env.NEXT_PUBLIC_SANITY_DATASET,
  token: process.env.SANITY_API_TOKEN,
  apiVersion: '2024-01-01',
  useCdn: false,
})

const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

async function processImage(url) {
  const res = await fetch(`${url}?w=${SOURCE_WIDTH}&fm=png`)
  if (!res.ok) throw new Error(`Download failed: ${res.status}`)
  const input = Buffer.from(await res.arrayBuffer())

  const { data: trimmed, info } = await sharp(input)
    .ensureAlpha()
    .trim({ threshold: 10 })
    .toBuffer({ resolveWithObject: true })

  const product = await sharp(trimmed)
    .resize({ width: BOX.width, height: BOX.height, fit: 'inside' })
    .toBuffer({ resolveWithObject: true })

  const left = Math.round((CANVAS.width - product.info.width) / 2)
  const top = Math.round((CANVAS.height - product.info.height) / 2)

  const webp = await sharp({
    create: { ...CANVAS, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([{ input: product.data, left, top }])
    .webp({ quality: 82, alphaQuality: 90, effort: 5 })
    .toBuffer()

  return { webp, trimmedSize: `${info.width}x${info.height}`, input }
}

async function main() {
  const products = await client.fetch(`*[_type == "product" && defined(image.asset)]{
    _id, name,
    "asset": image.asset->{_id, url, mimeType, size, "width": metadata.dimensions.width, "hasAlpha": metadata.hasAlpha}
  }`)

  const todo = products.filter(({ name, asset }) =>
    ONLY ? ONLY.includes(name) : asset.hasAlpha && asset.width > 1920 && asset.mimeType !== 'image/webp'
  )
  console.log(`${todo.length} product image(s) to process${APPLY ? '' : ' (dry run)'}\n`)
  await mkdir(OUT_DIR, { recursive: true })

  let before = 0
  let after = 0
  for (const product of todo) {
    const { webp, trimmedSize } = await processImage(product.asset.url)
    before += product.asset.size
    after += webp.length
    const file = `${slug(product.name)}${product._id.startsWith('drafts.') ? '-draft' : ''}.webp`
    const line = `${product.name.padEnd(32)} ${(product.asset.size / 1e6).toFixed(1).padStart(5)} MB → ${(webp.length / 1e3).toFixed(0).padStart(4)} kB  (product ${trimmedSize})`

    if (!APPLY) {
      await writeFile(join(OUT_DIR, file), webp)
      console.log(line)
      continue
    }

    const asset = await client.assets.upload('image', webp, { filename: file, contentType: 'image/webp' })
    // Drafts come back from the query as their own documents, so patch each one separately.
    await client
      .patch(product._id)
      .set({ image: { _type: 'image', asset: { _type: 'reference', _ref: asset._id } } })
      .commit()
    console.log(`${line}  ✓ ${product._id} (old asset: ${product.asset._id})`)
  }

  console.log(`\nTotal: ${(before / 1e6).toFixed(0)} MB → ${(after / 1e6).toFixed(1)} MB`)
  if (!APPLY) console.log(`Previews in ${OUT_DIR}. Run with --apply to upload.`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
