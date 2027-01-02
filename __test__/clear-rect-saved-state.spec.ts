// A full-canvas clearRect() drops the recording also when the context has
// saved states. Nothing but the pixels may change: each later restore() must
// land on the clip and transform of its level. Every scene is compared with the
// same one cleared in two halves, which is recorded like any other draw.
import test from 'ava'

import { createCanvas } from '../index'

type Ctx = ReturnType<ReturnType<typeof createCanvas>['getContext']>

const W = 32
const H = 32

const clears: Record<string, (ctx: Ctx) => void> = {
  whole: (ctx) => ctx.clearRect(0, 0, W, H),
  halves: (ctx) => {
    ctx.clearRect(0, 0, W / 2, H)
    ctx.clearRect(W / 2, 0, W / 2, H)
  },
}

function clearWithIdentity(ctx: Ctx, clear: (ctx: Ctx) => void) {
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  clear(ctx)
  ctx.restore()
}

/** `sync` runs between the draws: nothing, a read, or a draw on another canvas. */
const syncs: Record<string, (ctx: Ctx) => void> = {
  nothing: () => {},
  read: (ctx) => void ctx.getImageData(0, 0, 1, 1),
  drawImage: (ctx) => {
    const other = createCanvas(W, H).getContext('2d')
    other.drawImage(ctx.canvas, 0, 0)
    other.getImageData(0, 0, 1, 1)
  },
}

const scenes: Record<string, (ctx: Ctx, clear: (ctx: Ctx) => void, sync: (ctx: Ctx) => void) => void> = {
  'the transform comes back': (ctx, clear, sync) => {
    ctx.translate(6, 4)
    ctx.fillStyle = 'red'
    ctx.fillRect(0, 0, 20, 20)
    sync(ctx)
    clearWithIdentity(ctx, clear)
    sync(ctx)
    ctx.fillStyle = 'blue'
    ctx.fillRect(0, 0, 8, 8)
  },
  'every level comes back': (ctx, clear, sync) => {
    ctx.scale(2, 2)
    ctx.save()
    ctx.translate(3, 0)
    ctx.save()
    ctx.rotate(0.3)
    ctx.fillRect(0, 0, 20, 20)
    sync(ctx)
    clearWithIdentity(ctx, clear)
    ctx.fillStyle = 'red'
    ctx.fillRect(1, 1, 4, 4)
    ctx.restore()
    sync(ctx)
    ctx.fillStyle = 'lime'
    ctx.fillRect(5, 5, 4, 4)
    ctx.restore()
    ctx.fillStyle = 'blue'
    ctx.fillRect(0, 10, 4, 4)
  },
  'a clip below still masks the clear': (ctx, clear, sync) => {
    ctx.fillStyle = 'red'
    ctx.fillRect(0, 0, W, H)
    ctx.save()
    ctx.beginPath()
    ctx.rect(8, 8, 8, 8)
    ctx.clip()
    sync(ctx)
    clearWithIdentity(ctx, clear)
    ctx.restore()
    sync(ctx)
    ctx.fillStyle = 'blue'
    ctx.fillRect(20, 20, 4, 4)
  },
  'a clip after the clear ends with its level': (ctx, clear, sync) => {
    ctx.save()
    ctx.fillRect(0, 0, W, H)
    sync(ctx)
    clear(ctx)
    ctx.beginPath()
    ctx.rect(8, 8, 8, 8)
    ctx.clip()
    ctx.fillStyle = 'red'
    ctx.fillRect(0, 0, W, H)
    sync(ctx)
    ctx.restore()
    ctx.fillStyle = 'blue'
    ctx.fillRect(20, 0, 8, W)
  },
}

for (const alpha of [true, false]) {
  for (const [name, scene] of Object.entries(scenes)) {
    for (const [syncName, sync] of Object.entries(syncs)) {
      test(`clearRect with saved states: ${name} (alpha: ${alpha}, between the draws: ${syncName})`, (t) => {
        const [whole, halves] = [clears.whole, clears.halves].map((clear) => {
          const ctx = createCanvas(W, H).getContext('2d', { alpha })
          scene(ctx, clear, sync)
          return ctx.getImageData(0, 0, W, H).data
        })
        t.deepEqual(whole, halves)
        t.true(whole.some((value, i) => i % 4 === 2 && value === 255))
      })
    }
  }
}

test('clearRect with saved states: an earlier drawImage keeps its pixels', (t) => {
  const ctx = createCanvas(W, H).getContext('2d')
  const other = createCanvas(W, H).getContext('2d')
  ctx.fillStyle = 'red'
  ctx.fillRect(0, 0, W, H)
  other.drawImage(ctx.canvas, 0, 0)
  clearWithIdentity(ctx, clears.whole)
  t.deepEqual([...ctx.getImageData(4, 4, 1, 1).data], [0, 0, 0, 0])
  t.deepEqual([...other.getImageData(4, 4, 1, 1).data], [255, 0, 0, 255])
})
