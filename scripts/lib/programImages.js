'use strict'

const { createHash } = require('node:crypto')
const sharp = require('sharp')
const {
  superResolveCover,
} = require('./coverSuperResolution')
const { WEBP_QUALITY } = require('./imageOptimize')

const COVER_MAX_DIMENSION = 1536
const COVER_MIN_BYTES = 500
const MIN_COVER_WIDTH = 720
const MIN_COVER_HEIGHT = 320
const MIN_CONTAIN_WIDTH = 256
const MIN_CONTAIN_HEIGHT = 96
const MAX_PHOTO_UPSCALE = 1.5
const CONTAIN_ABOVE_RATIO = 1.8
const SVG_RASTER_DENSITY = 384
const STORAGE_PREFIX = 'opportunities'
const COVER_CACHE_CONTROL = 'public, max-age=604800'

function extForContentType(contentType) {
  if (contentType.includes('png')) return 'png'
  if (contentType.includes('webp')) return 'webp'
  if (contentType.includes('gif')) return 'gif'
  if (contentType.includes('svg')) return 'svg'
  return 'jpg'
}

function extForFilename(filename) {
  const match = filename
    .toLowerCase()
    .match(/\.([a-z0-9]+)$/)
  if (!match) return 'jpg'
  const ext = match[1]
  if (ext === 'jpeg') return 'jpg'
  return ext
}

function svgAspectRatio(svgText) {
  const match = svgText.match(/viewBox=["']([^"']+)["']/)
  if (!match) return 1
  const parts = match[1].split(/\s+/).map(Number)
  if (parts.length !== 4 || !parts[3]) return 1
  return parts[2] / parts[3]
}

function fitForRatio(ratio) {
  return ratio > CONTAIN_ABOVE_RATIO ||
    ratio < 1 / CONTAIN_ABOVE_RATIO
    ? 'contain'
    : 'cover'
}

function isSvg(ext) {
  return ext === 'svg'
}

async function measureImage(buffer, ext) {
  if (isSvg(ext)) {
    const ratio = svgAspectRatio(buffer.toString('utf8'))
    return { width: null, height: null, ratio }
  }
  const { width, height, hasAlpha } = await sharp(
    buffer
  ).metadata()
  return {
    width: width || 0,
    height: height || 0,
    ratio: (width || 1) / (height || 1),
    hasAlpha,
  }
}

function assertMinBytes(buffer) {
  if (buffer.length < COVER_MIN_BYTES) {
    throw new Error(
      `image too small (${buffer.length}b), likely a placeholder`
    )
  }
}

function assertDimensionsLargeEnough(
  measurement,
  ext,
  imageFit
) {
  if (isSvg(ext)) return
  const contain = imageFit === 'contain'
  if (
    measurement.width <
      (contain ? MIN_CONTAIN_WIDTH : MIN_COVER_WIDTH) ||
    measurement.height <
      (contain ? MIN_CONTAIN_HEIGHT : MIN_COVER_HEIGHT)
  ) {
    throw new Error(
      `image too small (${measurement.width}x${measurement.height}), would look blurry at display size`
    )
  }
}

function toCoverWebp(buffer, ext) {
  const pipeline = isSvg(ext)
    ? sharp(buffer, { density: SVG_RASTER_DENSITY })
    : sharp(buffer, { animated: false })
  return pipeline
    .resize({
      width: COVER_MAX_DIMENSION,
      height: COVER_MAX_DIMENSION,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: WEBP_QUALITY })
    .toBuffer()
}

function coverObjectPath(slug) {
  return `${STORAGE_PREFIX}/${slug}/cover.webp`
}

function coverDownloadUrl(bucketName, objectPath) {
  return `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(
    objectPath
  )}?alt=media`
}

function defaultBucketName(projectId) {
  return `${projectId}.appspot.com`
}

const LEGACY_COVER_URL_PREFIX = '/assets/programs/'

function coverRepointDecision(
  currentImageUrl,
  canonicalUrl
) {
  if (
    currentImageUrl === undefined ||
    currentImageUrl === null ||
    currentImageUrl === ''
  ) {
    return 'unset'
  }
  if (typeof currentImageUrl !== 'string') return 'unset'
  if (currentImageUrl === canonicalUrl) return 'canonical'
  if (currentImageUrl.startsWith(LEGACY_COVER_URL_PREFIX)) {
    return 'legacy'
  }
  return 'foreign'
}

function shouldRepointCover(decision) {
  return decision !== 'foreign'
}

async function uploadCoverWebp(
  bucket,
  slug,
  webpBuffer,
  { versioned = false, sourceUrl } = {}
) {
  const hash = versioned
    ? createHash('sha256')
        .update(webpBuffer)
        .digest('hex')
        .slice(0, 16)
    : null
  const objectPath = hash
    ? `${STORAGE_PREFIX}/${slug}/cover-${hash}.webp`
    : coverObjectPath(slug)
  await bucket.file(objectPath).save(webpBuffer, {
    contentType: 'image/webp',
    metadata: {
      cacheControl: versioned
        ? 'public, max-age=31536000, immutable'
        : COVER_CACHE_CONTROL,
      ...(sourceUrl
        ? { metadata: { source: sourceUrl } }
        : {}),
    },
  })
  return coverDownloadUrl(bucket.name, objectPath)
}

async function planCoverFromBuffer(
  buffer,
  ext,
  {
    skipDimensionGate = false,
    fit,
    allowUpscale = false,
  } = {}
) {
  assertMinBytes(buffer)
  const measurement = await measureImage(buffer, ext)
  const naturalFit = fitForRatio(measurement.ratio)
  const imageFit = fit ?? naturalFit
  const scale =
    allowUpscale &&
    imageFit === 'cover' &&
    naturalFit === 'cover' &&
    !isSvg(ext) &&
    !measurement.hasAlpha
      ? Math.max(
          MIN_COVER_WIDTH / measurement.width,
          MIN_COVER_HEIGHT / measurement.height
        )
      : 1
  const upscaleWidth =
    scale > 1 && scale <= MAX_PHOTO_UPSCALE
      ? Math.ceil(measurement.width * scale)
      : undefined
  if (!skipDimensionGate && !upscaleWidth) {
    assertDimensionsLargeEnough(measurement, ext, imageFit)
  }
  return {
    imageFit,
    upscaled: Boolean(upscaleWidth),
    renderWebp: async () => {
      if (!upscaleWidth) return toCoverWebp(buffer, ext)
      const enhanced = await superResolveCover(buffer)
      return enhanced
        .resize({
          width: upscaleWidth,
          withoutEnlargement: true,
        })
        .webp({ quality: WEBP_QUALITY })
        .toBuffer()
    },
  }
}

async function buildCoverFromBuffer(buffer, ext, options) {
  const { renderWebp, ...cover } =
    await planCoverFromBuffer(buffer, ext, options)
  return { ...cover, webp: await renderWebp() }
}

module.exports = {
  COVER_MAX_DIMENSION,
  COVER_MIN_BYTES,
  CONTAIN_ABOVE_RATIO,
  STORAGE_PREFIX,
  WEBP_QUALITY,
  extForContentType,
  extForFilename,
  svgAspectRatio,
  fitForRatio,
  measureImage,
  assertMinBytes,
  toCoverWebp,
  coverObjectPath,
  coverDownloadUrl,
  defaultBucketName,
  uploadCoverWebp,
  planCoverFromBuffer,
  buildCoverFromBuffer,
  coverRepointDecision,
  shouldRepointCover,
  LEGACY_COVER_URL_PREFIX,
}
