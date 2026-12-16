'use strict'

const { readFile } = require('node:fs/promises')
const { join } = require('node:path')
const sharp = require('sharp')

const MODEL_SCALE = 4
const TILE_SIZE = 256
// Keep the model's convolution context around each internal tile edge.
const TILE_PADDING = 24

let sessionPromise

async function loadSession() {
  const {
    env,
    InferenceSession,
  } = require('onnxruntime-web')
  env.wasm.numThreads = 1
  const model = await readFile(
    join(__dirname, '../models/clear-reality-v1/model.onnx')
  )
  return InferenceSession.create(model, {
    executionProviders: ['wasm'],
  })
}

async function upscaleTile(session, source, target, tile) {
  const { Tensor } = require('onnxruntime-web')
  const { x, y, width, height } = tile
  const left = Math.max(0, x - TILE_PADDING)
  const top = Math.max(0, y - TILE_PADDING)
  const inputWidth =
    Math.min(source.width, x + width + TILE_PADDING) - left
  const inputHeight =
    Math.min(source.height, y + height + TILE_PADDING) - top
  const inputArea = inputWidth * inputHeight
  const input = new Float32Array(3 * inputArea)

  for (let row = 0; row < inputHeight; row++) {
    for (let col = 0; col < inputWidth; col++) {
      const pixel = row * inputWidth + col
      const offset =
        3 * ((top + row) * source.width + left + col)
      input[pixel] = source.data[offset] / 255
      input[pixel + inputArea] =
        source.data[offset + 1] / 255
      input[pixel + 2 * inputArea] =
        source.data[offset + 2] / 255
    }
  }

  const tensor = new Tensor('float32', input, [
    1,
    3,
    inputHeight,
    inputWidth,
  ])
  let output
  try {
    const result = await session.run({ input: tensor })
    output = result.output
    const data = output.data
    const outputWidth = inputWidth * MODEL_SCALE
    const outputArea = inputArea * MODEL_SCALE ** 2
    const cropLeft = (x - left) * MODEL_SCALE
    const cropTop = (y - top) * MODEL_SCALE

    for (let row = 0; row < height * MODEL_SCALE; row++) {
      for (let col = 0; col < width * MODEL_SCALE; col++) {
        const pixel =
          (cropTop + row) * outputWidth + cropLeft + col
        const offset =
          3 *
          ((y * MODEL_SCALE + row) * target.width +
            x * MODEL_SCALE +
            col)
        target.data[offset] = data[pixel] * 255
        target.data[offset + 1] =
          data[pixel + outputArea] * 255
        target.data[offset + 2] =
          data[pixel + 2 * outputArea] * 255
      }
    }
  } finally {
    tensor.dispose()
    output?.dispose()
  }
}

async function superResolveCover(buffer) {
  const { data, info } = await sharp(buffer)
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true })

  sessionPromise ??= loadSession().catch((error) => {
    sessionPromise = undefined
    throw error
  })
  const session = await sessionPromise
  const { width, height } = info
  const outputWidth = width * MODEL_SCALE
  const outputHeight = height * MODEL_SCALE
  const pixels = new Uint8ClampedArray(
    3 * outputWidth * outputHeight
  )
  const source = { data, width, height }
  const target = { data: pixels, width: outputWidth }

  for (let y = 0; y < height; y += TILE_SIZE) {
    for (let x = 0; x < width; x += TILE_SIZE) {
      await upscaleTile(session, source, target, {
        x,
        y,
        width: Math.min(TILE_SIZE, width - x),
        height: Math.min(TILE_SIZE, height - y),
      })
    }
  }

  return sharp(Buffer.from(pixels.buffer), {
    raw: {
      width: outputWidth,
      height: outputHeight,
      channels: 3,
    },
  })
}

module.exports = { superResolveCover }
