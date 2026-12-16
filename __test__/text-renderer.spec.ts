// setTextRenderer() switches a running process between the 'portable' text
// renderer (the default: the same text on every OS) and the 'system' one
// (Chrome's per-OS text). A switched process must draw and measure like a process that started
// in that mode. The tests switch this process, so they run one at a time and
// each switches back to the default at the end.
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import test, { type ExecutionContext } from 'ava'

import { createCanvas, getTextRenderer, GlobalFonts, Image, setTextRenderer, type SKRSContext2D } from '../index'

const __dirname = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

// Where the system renderer draws with another gamma than the default one.
const GAMMA_OS = process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32'
const macTest = process.platform === 'darwin' ? test.serial : test.serial.skip

GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'Lato-Regular.ttf'), 'UsLato')
GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'iosevka-slab-regular.ttf'), 'UsIosevka')

function backToDefault(t: ExecutionContext) {
  t.teardown(() => setTextRenderer('portable'))
}

function measure(api: { createCanvas: typeof createCanvas } = { createCanvas }) {
  const ctx = api.createCanvas(10, 10).getContext('2d')
  ctx.font = '50px UsIosevka'
  const m = ctx.measureText('@napi-rs/canvas')
  return [
    m.width,
    m.actualBoundingBoxLeft,
    m.actualBoundingBoxRight,
    m.actualBoundingBoxAscent,
    m.actualBoundingBoxDescent,
    m.fontBoundingBoxAscent,
    m.fontBoundingBoxDescent,
  ]
}

function pixels(ctx: SKRSContext2D) {
  return Array.from(ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data)
}

// Gray text on a transparent canvas: the text gamma shows in its edges.
function drawText(canvas: ReturnType<typeof createCanvas>) {
  const ctx = canvas.getContext('2d')
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#888'
  ctx.font = '13px UsLato'
  ctx.fillText('Hamburgefonstiv', 2, 18)
  return pixels(ctx)
}

// The first test: nothing in this process has switched yet.
test.serial('getTextRenderer is portable at start', (t) => {
  t.is(getTextRenderer(), 'portable')
})

test.serial('setTextRenderer returns nothing, and the same mode again changes nothing', (t) => {
  backToDefault(t)
  t.is(typeof setTextRenderer, 'function')
  const portable = measure()
  t.is(setTextRenderer('portable'), undefined)
  t.is(getTextRenderer(), 'portable')
  t.deepEqual(measure(), portable)
  t.is(setTextRenderer('system'), undefined)
  t.is(getTextRenderer(), 'system')
  const system = measure()
  t.is(setTextRenderer('system'), undefined)
  t.is(getTextRenderer(), 'system')
  t.deepEqual(measure(), system)
  setTextRenderer('portable')
  t.is(getTextRenderer(), 'portable')
  t.deepEqual(measure(), portable)
})

test.serial('setTextRenderer throws a TypeError for any other value and keeps the mode', (t) => {
  backToDefault(t)
  const set = setTextRenderer as (renderer?: unknown) => void
  const cases: [unknown, string][] = [
    [undefined, 'undefined'],
    [null, 'null'],
    [true, 'true'],
    [false, 'false'],
    [1, '1'],
    ['System', "'System'"],
    ['', "''"],
    [Symbol('system'), 'a symbol'],
    [{ toString: () => 'system' }, 'an object'],
    [() => 'system', 'a function'],
  ]
  for (const mode of ['portable', 'system'] as const) {
    setTextRenderer(mode)
    for (const [value, shown] of cases) {
      t.throws(() => set(value), {
        instanceOf: TypeError,
        message: `Invalid text renderer: ${shown}, expected 'portable' or 'system'`,
      })
      t.is(getTextRenderer(), mode)
    }
    t.throws(() => set(), { instanceOf: TypeError })
    t.is(getTextRenderer(), mode)
  }
})

// __test__/font-renderer-probe.ts in a new process, with the steps it lists.
function probe(steps: string[], env: Record<string, string>) {
  const { stdout, stderr, status } = spawnSync(
    process.execPath,
    [...process.execArgv, join(__dirname, 'font-renderer-probe.ts'), ...steps],
    {
      cwd: join(__dirname, '..'),
      env: { ...process.env, ...env },
      encoding: 'utf8',
    },
  )
  if (status !== 0) throw new Error(stderr)
  return JSON.parse(stdout)
}

// The two probe processes are compared field by field. A process that warmed
// its caches in one renderer and then switched can transiently resolve a bold
// fallback font to a face whose ink box is a pixel off from a process that
// started in that renderer (seen as an actualBoundingBoxRight difference on
// bold NoSuchFamily/Times/serif, Windows x86_64). Rerun the pair while it
// differs so that transient mismatch does not fail the run; a deterministic
// mismatch still fails on the last attempt.
function probePair(
  freshSteps: string[],
  switchedSteps: string[],
  env: Record<string, string>,
  attempts = 3,
) {
  let fresh = probe(freshSteps, env)
  let switched = probe(switchedSteps, env)
  for (let attempt = 1; attempt < attempts && !isDeepStrictEqual(switched, fresh); attempt++) {
    fresh = probe(freshSteps, env)
    switched = probe(switchedSteps, env)
  }
  return { fresh, switched }
}

for (const [label, env] of [
  ['', {}],
  [' with DISABLE_SYSTEM_FONTS_LOAD', { DISABLE_SYSTEM_FONTS_LOAD: '1' }],
] as const) {
  test.serial(`a process switched after drawing equals one started with the system renderer${label}`, (t) => {
    const { fresh, switched } = probePair(['switch:system', 'register', 'probe'], ['register', 'warm', 'switch:system', 'probe'], env)
    t.deepEqual(switched, fresh)
  })

  test.serial(`a process switched back equals one that never switched${label}`, (t) => {
    const { fresh, switched } = probePair(['register', 'probe'], ['switch:system', 'register', 'warm', 'switch:portable', 'probe'], env)
    t.deepEqual(switched, fresh)
  })
}

test.serial('a FontKey and a setAlias name survive switching', (t) => {
  backToDefault(t)
  const width = (font: string) => {
    const ctx = createCanvas(10, 10).getContext('2d')
    ctx.font = font
    return ctx.measureText('Hamburgefonstiv').width
  }
  const key = GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'SourceSerifPro-Regular.ttf'), 'SwSerif')
  t.truthy(key)
  t.true(GlobalFonts.setAlias('SwSerif', 'SwAlias'))
  const before = width('20px SwAlias')
  t.is(before, width('20px SwSerif'))
  t.true(GlobalFonts.has('SwAlias'))
  setTextRenderer('system')
  t.true(GlobalFonts.has('SwSerif'))
  t.true(GlobalFonts.has('SwAlias'))
  t.is(width('20px SwAlias'), width('20px SwSerif'))
  setTextRenderer('portable')
  t.is(width('20px SwAlias'), before)
  t.true(GlobalFonts.remove(key!))
  t.false(GlobalFonts.has('SwSerif'))
})

function textWidth(font: string) {
  const ctx = createCanvas(10, 10).getContext('2d')
  ctx.font = font
  return ctx.measureText('Hamburgefonstiv').width
}

// A font file deleted after registering cannot be made again: the font keeps
// the face it had, its FontKey and its names. Windows cannot delete a font
// file while it is open.
;(process.platform === 'win32' ? test.serial.skip : test.serial)(
  'a font whose file is gone survives switching',
  (t) => {
    backToDefault(t)
    const dir = mkdtempSync(join(tmpdir(), 'canvas-gone-'))
    t.teardown(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'gone.ttf')
    copyFileSync(join(__dirname, 'fonts', 'iosevka-slab-regular.ttf'), file)
    const key = GlobalFonts.registerFromPath(file, 'UsGone')
    t.truthy(key)
    const before = textWidth('20px UsGone')
    rmSync(file)
    setTextRenderer('system')
    t.true(GlobalFonts.has('UsGone'))
    t.not(textWidth('20px UsGone'), textWidth('20px UsNoSuchFamily'))
    setTextRenderer('portable')
    t.true(GlobalFonts.has('UsGone'))
    t.is(textWidth('20px UsGone'), before)
    t.true(GlobalFonts.remove(key!))
    t.false(GlobalFonts.has('UsGone'))
  },
)

// A font file replaced on disk after registering is not read again: the
// font keeps the content it was registered with in both modes.
test.serial('a font whose file is replaced keeps its content across switching', (t) => {
  backToDefault(t)
  const dir = mkdtempSync(join(tmpdir(), 'canvas-replaced-'))
  t.teardown(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'font.ttf')
  copyFileSync(join(__dirname, 'fonts', 'SourceSerifPro-Regular.ttf'), file)
  const key = GlobalFonts.registerFromPath(file, 'UsReplaced')
  const oswald = GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'Oswald.ttf'), 'UsReplacedOswald')
  t.teardown(() => GlobalFonts.removeBatch([key!, oswald!]))
  const before = textWidth('20px UsReplaced')
  t.not(before, textWidth('20px UsReplacedOswald'))
  // Replace it the way an atomic write does: a new file renamed over it.
  copyFileSync(join(__dirname, 'fonts', 'Oswald.ttf'), join(dir, 'next.ttf'))
  renameSync(join(dir, 'next.ttf'), file)
  setTextRenderer('system')
  t.not(textWidth('20px UsReplaced'), textWidth('20px UsReplacedOswald'))
  setTextRenderer('portable')
  t.is(textWidth('20px UsReplaced'), before)
})

// setAlias names are replayed in call order, so an alias of an alias whose
// name sorts first still finds the alias it names.
test.serial('a chain of setAlias names survives switching', (t) => {
  backToDefault(t)
  // Not Lato: on a Linux with no installed fonts the fallback for a missing
  // family is the first registered font, UsLato. Not a file the spec
  // registers at the top either: registerFromPath dedupes by path, so the
  // teardown would remove that font too.
  const key = GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'Oswald.ttf'), 'ZChainBase')
  t.teardown(() => {
    GlobalFonts.remove(key!)
  })
  t.true(GlobalFonts.setAlias('ZChainBase', 'AChainFirst'))
  t.true(GlobalFonts.setAlias('AChainFirst', 'BChainSecond'))
  const before = textWidth('20px BChainSecond')
  t.not(before, textWidth('20px UsNoSuchFamily'))
  for (const mode of ['system', 'portable'] as const) {
    setTextRenderer(mode)
    t.true(GlobalFonts.has('AChainFirst'))
    t.true(GlobalFonts.has('BChainSecond'))
    t.is(textWidth('20px BChainSecond'), textWidth('20px ZChainBase'))
  }
  t.is(textWidth('20px BChainSecond'), before)
})

// A font registered under a setAlias name after the setAlias call is the
// newer face of that style, so it draws (Chrome 157: a FontFace added after
// another of the same style wins), also once the fonts are made again.
test.serial('a font registered under a setAlias name after the call wins across switching', (t) => {
  backToDefault(t)
  const base = GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'RobotoMono-VariableFont_wght.ttf'), 'UsAliasBase')
  t.true(GlobalFonts.setAlias('UsAliasBase', 'UsAliasShared'))
  const serif = GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'SourceSerifPro-Regular.ttf'), 'UsAliasShared')
  t.teardown(() => GlobalFonts.removeBatch([base!, serif!]))
  const before = textWidth('20px UsAliasShared')
  t.is(before, textWidth('20px "Source Serif Pro"'))
  t.not(before, textWidth('20px UsAliasBase'))
  for (const mode of ['system', 'portable'] as const) {
    setTextRenderer(mode)
    t.is(textWidth('20px UsAliasShared'), textWidth('20px "Source Serif Pro"'))
  }
  t.is(textWidth('20px UsAliasShared'), before)
})

// A setAlias call again picks the face the family has now; a rebuild (a
// removal or a switch) keeps that pick.
test.serial('a repeated setAlias call keeps its face across a rebuild', (t) => {
  backToDefault(t)
  const bold = GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'SourceHanSerifCN-Bold.ttf'), 'UsRepeatA')
  t.true(GlobalFonts.setAlias('UsRepeatA', 'UsRepeatB'))
  const boldWidth = textWidth('20px UsRepeatB')
  const regular = GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'SourceSerifPro-Regular.ttf'), 'UsRepeatA')
  t.true(GlobalFonts.setAlias('UsRepeatA', 'UsRepeatB'))
  const other = GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'Oswald.ttf'), 'UsRepeatOther')
  t.teardown(() => GlobalFonts.removeBatch([bold!, regular!]))
  const before = textWidth('20px UsRepeatB')
  t.not(before, boldWidth)
  t.is(before, textWidth('20px UsRepeatA'))
  t.true(GlobalFonts.remove(other!))
  t.is(textWidth('20px UsRepeatB'), before)
  for (const mode of ['system', 'portable'] as const) {
    setTextRenderer(mode)
    t.is(textWidth('20px UsRepeatB'), textWidth('20px UsRepeatA'))
  }
  t.is(textWidth('20px UsRepeatB'), before)
})

// Every face of an installed collection (Helvetica.ttc) is listed, so bold
// Helvetica is the real bold face, in both modes and after switching back.
macTest('installed collection files list every face on macOS', (t) => {
  backToDefault(t)
  const weights = () =>
    GlobalFonts.families.find(({ family }) => family === 'Helvetica')?.styles.map(({ weight }) => weight) ?? []
  const boldGain = () => textWidth('bold 20px Helvetica') - textWidth('20px Helvetica')
  for (const mode of ['portable', 'system', 'portable'] as const) {
    setTextRenderer(mode)
    t.true(weights().includes(700), mode)
    t.true(boldGain() > 5, mode)
  }
})

// A name a font gains later makes it the newest face of that name: it draws
// in place of the font registered under the name before (Chrome 157: the
// FontFace added last wins), also across switching.
test.serial('a name a font gains later draws its face across switching', (t) => {
  backToDefault(t)
  const oswald = readFileSync(join(__dirname, 'fonts', 'Oswald.ttf'))
  const first = GlobalFonts.register(oswald, 'UsOrderA')
  const serif = GlobalFonts.register(
    readFileSync(join(__dirname, 'fonts', 'SourceSerifPro-Regular.ttf')),
    'UsOrderShared',
  )
  t.is(GlobalFonts.register(oswald, 'UsOrderShared')?.typefaceId, first?.typefaceId)
  t.teardown(() => GlobalFonts.removeBatch([first!, serif!]))
  const before = textWidth('20px UsOrderShared')
  t.is(before, textWidth('20px UsOrderA'))
  t.not(before, textWidth('20px "Source Serif Pro"'))
  setTextRenderer('system')
  t.is(textWidth('20px UsOrderShared'), textWidth('20px UsOrderA'))
  setTextRenderer('portable')
  t.is(textWidth('20px UsOrderShared'), before)
})

test.serial('a canvas made before a switch draws like a new one once its size is set', (t) => {
  backToDefault(t)
  for (const [from, to] of [
    ['system', 'portable'],
    ['portable', 'system'],
  ] as const) {
    setTextRenderer(from)
    const old = createCanvas(160, 24)
    drawText(old)
    setTextRenderer(to)
    const fresh = drawText(createCanvas(160, 24))
    if (from === 'system' && GAMMA_OS) {
      // The old canvas keeps the system renderer's text gamma.
      t.notDeepEqual(drawText(old), fresh)
    }
    old.width = 160
    t.deepEqual(drawText(old), fresh, `${from} -> ${to}`)
  }
})

test.serial('an SVG image draws its text with the current renderer', async (t) => {
  backToDefault(t)
  const image = new Image()
  await new Promise((resolve, reject) => {
    image.onload = resolve
    image.onerror = reject
    image.src = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="24"><text x="2" y="18" font-family="UsLato" font-size="13">Hamburgefonstiv</text></svg>',
    )
  })
  const draw = () => {
    const ctx = createCanvas(160, 24).getContext('2d')
    ctx.drawImage(image, 0, 0)
    return pixels(ctx)
  }
  const portable = draw()
  t.true(portable.some((value) => value !== 0))
  setTextRenderer('system')
  if (GAMMA_OS) {
    t.notDeepEqual(draw(), portable)
  }
  setTextRenderer('portable')
  t.deepEqual(draw(), portable)
})

// Jest runs index.js again for each test file (module-reload.spec.ts). The
// mode belongs to the native binding, so it stays.
test.serial('loading index.js again keeps the mode', (t) => {
  backToDefault(t)
  const portable = measure()
  setTextRenderer('system')
  const system = measure()
  for (const file of ['../index.js', '../js-binding.js', '../geometry.js', '../load-image.js', '../node-canvas.js']) {
    delete require.cache[require.resolve(file)]
  }
  const reloaded = require('../index.js') as typeof import('../index')
  t.deepEqual(measure(reloaded), system)
  if (process.platform === 'darwin') {
    // CoreText's descent: 10, FreeType's: 14.
    t.notDeepEqual(system, portable)
  }
  t.is(reloaded.getTextRenderer(), 'system')
  reloaded.setTextRenderer('portable')
  t.deepEqual(measure(reloaded), portable)
})

// A new process with HOME at a temp folder whose Library/Fonts holds Lato
// with an upper-case extension. By default the per-user folder is loaded with
// FreeType; the system renderer lists CoreText's fonts instead (CoreText does
// not read HOME, so Lato is not checked there).
const HOME_PROBE = `
const { GlobalFonts, setTextRenderer } = require('./index.js')
const list = () => GlobalFonts.families.map(({ family, styles }) => family + ':' + styles.length).sort()
const out = { first: list() }
setTextRenderer('system')
out.loaded = GlobalFonts.loadSystemFonts()
out.loadedAgain = GlobalFonts.loadSystemFonts()
out.faces = GlobalFonts.families.reduce((n, family) => n + family.styles.length, 0)
setTextRenderer('portable')
out.back = list()
console.log(JSON.stringify(out))
`

macTest('the per-user font folder comes back after a switch on macOS', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'canvas-home-'))
  t.teardown(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'Library', 'Fonts'), { recursive: true })
  copyFileSync(join(__dirname, 'fonts', 'Lato-Regular.ttf'), join(home, 'Library', 'Fonts', 'UPPER.TTF'))
  const { stdout, stderr, status } = spawnSync(process.execPath, ['-e', HOME_PROBE], {
    cwd: join(__dirname, '..'),
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
  })
  if (status !== 0) throw new Error(stderr)
  const out = JSON.parse(stdout)
  t.true(out.first.includes('Lato:1'))
  t.true(out.first.some((family: string) => family.startsWith('Helvetica:')))
  // No FreeType face is left among CoreText's.
  t.true(out.loaded > 0)
  t.is(out.loadedAgain, out.loaded)
  t.is(out.faces, out.loaded)
  t.deepEqual(out.back, out.first)
})

// Removing a font drops the setAlias names that lead to it, chained ones
// too, with remove() and with removeBatch().
for (const how of ['remove', 'removeBatch'] as const) {
  test.serial(`${how} drops a chain of setAlias names after a switch`, (t) => {
    backToDefault(t)
    const key = GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'Oswald.ttf'), 'UsDropA')
    t.true(GlobalFonts.setAlias('UsDropA', 'UsDropB'))
    t.true(GlobalFonts.setAlias('UsDropB', 'UsDropC'))
    setTextRenderer('system')
    setTextRenderer('portable')
    t.true(GlobalFonts.has('UsDropC'))
    if (how === 'remove') {
      t.true(GlobalFonts.remove(key!))
    } else {
      GlobalFonts.removeBatch([key!])
    }
    t.false(GlobalFonts.has('UsDropB'))
    t.false(GlobalFonts.has('UsDropC'))
  })
}

// An alias name that is also an installed family does not move to that
// installed font when the registered font behind it is removed.
for (const how of ['remove', 'removeBatch'] as const) {
  macTest(`${how} does not move an alias chain to an installed font of the same name on macOS`, (t) => {
    const out = macProbe(
      `const { join } = require('path')
const { GlobalFonts, createCanvas } = require('./index.js')
const width = (font) => {
  const ctx = createCanvas(10, 10).getContext('2d')
  ctx.font = font
  return ctx.measureText('Hamburgefonstiv').width
}
const key = GlobalFonts.registerFromPath(join('__test__', 'fonts', 'Oswald.ttf'), 'UsCollideBase')
GlobalFonts.setAlias('UsCollideBase', 'Helvetica')
GlobalFonts.setAlias('Helvetica', 'UsCollideLeaf')
const before = GlobalFonts.has('UsCollideLeaf')
if (process.env.HOW === 'remove') GlobalFonts.remove(key)
else GlobalFonts.removeBatch([key])
console.log(JSON.stringify({ before, after: GlobalFonts.has('UsCollideLeaf'), removedAll: GlobalFonts.removeAll() }))`,
      { DISABLE_SYSTEM_FONTS_LOAD: '1', HOW: how },
    )
    t.deepEqual(out, { before: true, after: false, removedAll: 0 })
  })
}

// A setAlias of an installed family keeps working in a mode that finds the
// family only by name (CoreText does not list Courier).
macTest('a setAlias of an installed family survives switching on macOS', (t) => {
  backToDefault(t)
  t.true(GlobalFonts.setAlias('Courier', 'UsBrandCourier'))
  t.true(GlobalFonts.setAlias('UsBrandCourier', 'UsBrandCourier2'))
  const courier = textWidth('20px Courier')
  t.is(textWidth('20px UsBrandCourier2'), courier)
  for (const mode of ['system', 'portable'] as const) {
    setTextRenderer(mode)
    t.true(GlobalFonts.has('UsBrandCourier'), mode)
    t.is(textWidth('20px UsBrandCourier'), textWidth('20px Courier'), mode)
    t.is(textWidth('20px UsBrandCourier2'), textWidth('20px Courier'), mode)
    // An unrelated removal rebuilds too, and keeps the alias.
    for (const how of ['remove', 'removeBatch'] as const) {
      const other = GlobalFonts.registerFromPath(join(__dirname, 'fonts', 'Oswald.ttf'), 'UsCourierOther')
      if (how === 'remove') {
        t.true(GlobalFonts.remove(other!))
      } else {
        GlobalFonts.removeBatch([other!])
      }
      t.is(textWidth('20px UsBrandCourier2'), textWidth('20px Courier'), `${mode} ${how}`)
    }
  }
  t.is(textWidth('20px UsBrandCourier2'), courier)
})

// A collection can have an unreadable face zero and a valid second face.
// Replace a user font after import so the first lookup must read the new file.
macTest('portable lookup reads the second face of a replaced font even if the first is broken', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'canvas-home-'))
  t.teardown(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, 'Library', 'Fonts')
  mkdirSync(dir, { recursive: true })
  copyFileSync(join(__dirname, 'fonts', 'RMStatic-Regular.ttf'), join(dir, 'user.ttf'))

  // TTC v1 with offsets [0, 20]. Table offsets are relative to the whole file.
  const header = Buffer.from('7474636600010000000000020000000000000014', 'hex')
  const bold = readFileSync(join(__dirname, 'fonts', 'RMStatic-Bold.ttf'))
  for (let i = 0; i < bold.readUInt16BE(4); i++) {
    const offset = 12 + 16 * i + 8
    bold.writeUInt32BE(bold.readUInt32BE(offset) + header.length, offset)
  }
  writeFileSync(join(home, 'replacement.ttc'), Buffer.concat([header, bold]))
  const weights = macProbe(
    `const { GlobalFonts } = require('./index.js')
const { renameSync } = require('node:fs')
const { HOME } = process.env
renameSync(HOME + '/replacement.ttc', HOME + '/Library/Fonts/user.ttf')
const family = GlobalFonts.families.find(({ family }) => family === 'RMStatic')
console.log(JSON.stringify(family?.styles.map(({ weight }) => weight) ?? []))`,
    { HOME: home },
  )
  t.deepEqual(weights, [700])
})

// With DISABLE_SYSTEM_FONTS_LOAD, loadSystemFonts() takes the user font
// folder too, as startup does.
macTest('loadSystemFonts takes the per-user font folder on macOS', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'canvas-home-'))
  t.teardown(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'Library', 'Fonts'), { recursive: true })
  copyFileSync(join(__dirname, 'fonts', 'Lato-Regular.ttf'), join(home, 'Library', 'Fonts', 'UPPER.TTF'))
  const out = macProbe(
    `const { GlobalFonts } = require('./index.js')
const has = () => GlobalFonts.families.some(({ family }) => family === 'Lato')
const before = has()
GlobalFonts.loadSystemFonts()
console.log(JSON.stringify({ before, after: has() }))`,
    { HOME: home, DISABLE_SYSTEM_FONTS_LOAD: '1' },
  )
  t.deepEqual(out, { before: false, after: true })
})

// Each mode makes its faces once: switching back and forth (and listing the
// families, which lists the installed fonts) does not keep adding faces.
;(process.platform === 'win32' ? test.serial.skip : test.serial)(
  'switching back and forth does not grow memory',
  (t) => {
    const out = macProbe(`const { GlobalFonts, setTextRenderer } = require('./index.js')
const round = () => {
  for (const mode of ['system', 'portable']) {
    setTextRenderer(mode)
    GlobalFonts.families.length
  }
}
round()
round()
const before = process.memoryUsage().rss
for (let i = 0; i < 6; i++) round()
console.log(JSON.stringify({ growth: (process.memoryUsage().rss - before) / 2 ** 20 }))`)
    t.true(out.growth < 150, `RSS grew by ${out.growth} MiB`)
  },
)

// Each mode's installed font managers are made once, so many switches with
// nothing listed (DISABLE_SYSTEM_FONTS_LOAD, no drawing) keep memory flat.
macTest('many switches do not add installed font managers on macOS', (t) => {
  const out = macProbe(
    `const { setTextRenderer } = require('./index.js')
const round = () => {
  setTextRenderer('system')
  setTextRenderer('portable')
}
for (let i = 0; i < 5; i++) round()
const before = process.memoryUsage().rss
for (let i = 0; i < 60; i++) round()
console.log(JSON.stringify({ growth: (process.memoryUsage().rss - before) / 2 ** 20 }))`,
    { DISABLE_SYSTEM_FONTS_LOAD: '1' },
  )
  t.true(out.growth < 30, `RSS grew by ${out.growth} MiB`)
})

// A font parsed on a worker while another thread switches is in one mode:
// its units and its family rules come from the same mode.
macTest('a font parsed during a switch on a worker uses one mode', (t) => {
  const out = macProbe(`const { Worker } = require('worker_threads')
const { join } = require('path')
const index = join(process.cwd(), 'index.js')
const { createCanvas, setTextRenderer } = require(index)
const parse = () => {
  const ctx = createCanvas(10, 10).getContext('2d')
  ctx.font = '10ex BlinkMacSystemFont'
  return ctx.font
}
const valid = new Set([parse()])
setTextRenderer('system')
valid.add(parse())
setTextRenderer('portable')
const code = \`
const { parentPort } = require('worker_threads')
const { createCanvas } = require(\${JSON.stringify(index)})
const seen = new Set()
for (let i = 0; i < 3000; i++) {
  const ctx = createCanvas(10, 10).getContext('2d')
  ctx.font = '10ex BlinkMacSystemFont'
  seen.add(ctx.font)
}
parentPort.postMessage([...seen])
\`
const workers = [0, 1].map(() => new Worker(code, { eval: true }))
const done = workers.map((w) => new Promise((resolve) => w.once('message', resolve)))
let running = true
Promise.all(done).then((lists) => {
  running = false
  const seen = [...new Set(lists.flat())]
  console.log(JSON.stringify({ valid: [...valid], bad: seen.filter((v) => !valid.has(v)) }))
})
const flip = (system) => {
  if (!running) return
  setTextRenderer(system ? 'system' : 'portable')
  setImmediate(() => flip(!system))
}
flip(true)`)
  t.is(out.valid.length, 2)
  t.deepEqual(out.bad, [])
})

// A new process that runs PROBE_STEPS (comma separated) and prints what
// '20px Helvetica' measures and the first family after each "state" step.
const HELVETICA_PROBE = `
const { join } = require('path')
const { GlobalFonts, createCanvas, setTextRenderer } = require('./index.js')
const width = (font) => {
  const ctx = createCanvas(10, 10).getContext('2d')
  ctx.font = font
  return ctx.measureText('Hamburgefonstiv').width
}
const out = []
for (const step of process.env.PROBE_STEPS.split(',')) {
  if (step === 'register') GlobalFonts.registerFromPath(join('__test__', 'fonts', 'Lato-Regular.ttf'), 'Helvetica')
  else if (step === 'switch:system') setTextRenderer('system')
  else if (step === 'switch:portable') setTextRenderer('portable')
  else if (step === 'state') out.push({ width: width('20px Helvetica'), lato: width('20px Lato'), first: GlobalFonts.families[0].family })
}
console.log(JSON.stringify(out))
`

function macProbe(script: string, env: Record<string, string> = {}) {
  const { stdout, stderr, status } = spawnSync(process.execPath, ['-e', script], {
    cwd: join(__dirname, '..'),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  })
  if (status !== 0) throw new Error(stderr)
  return JSON.parse(stdout)
}

// Installed fonts register first, so a registered font under an installed
// family name comes after the installed faces, before and after a switch.
macTest('installed fonts stay before registered fonts across a switch on macOS', (t) => {
  const helvetica = (steps: string[]) => macProbe(HELVETICA_PROBE, { PROBE_STEPS: steps.join(',') })
  const [portable] = helvetica(['register', 'state'])
  const [system] = helvetica(['switch:system', 'register', 'state'])
  // A name registered over an installed family works like a FontFace: the
  // family list that names it draws Lato (Chrome 157: 47.64 for "Ag" at 40px).
  t.is(portable.width, portable.lato)
  t.is(system.width, system.lato)
  t.deepEqual(helvetica(['register', 'switch:system', 'state', 'switch:portable', 'state']), [system, portable])
})

// The same with another spelling of the name (Chrome 157: FontFace
// "helvetica" draws for "40px Helvetica", 47.64) and with setAlias:
// setAlias(a, b) aliases the face text naming a uses now (Lato), and
// setAlias(a, a) changes nothing. Helvetica is CoreText's, outside the
// registered fonts. Kept after a rebuild and a renderer switch.
const HELVETICA_ALIAS_PROBE = `
const { join } = require('path')
const { GlobalFonts, createCanvas, setTextRenderer } = require('./index.js')
const { RENDERER, PROBE_STEPS } = process.env
setTextRenderer(RENDERER)
const width = (font) => {
  const ctx = createCanvas(10, 10).getContext('2d')
  ctx.font = font
  return ctx.measureText('Ag').width
}
const out = []
// register:name[:file] (Lato by default), remove[:file]
const keys = {}
for (const step of PROBE_STEPS.split(',')) {
  const [kind, a, b] = step.split(':')
  if (kind === 'register') keys[b ?? 'Lato-Regular.ttf'] = GlobalFonts.registerFromPath(join('__test__', 'fonts', b ?? 'Lato-Regular.ttf'), a)
  else if (kind === 'remove') GlobalFonts.remove(keys[a ?? 'Lato-Regular.ttf'])
  else if (kind === 'alias') out.push(GlobalFonts.setAlias(a, b))
  else if (kind === 'rebuild') GlobalFonts.remove(GlobalFonts.registerFromPath(join('__test__', 'fonts', 'Oswald.ttf'), 'Unrelated'))
  else if (kind === 'switch') {
    setTextRenderer(RENDERER === 'system' ? 'portable' : 'system')
    setTextRenderer(RENDERER)
  } else out.push(['40px Helvetica', '40px HELVETICA', 'bold 40px Helvetica', '40px Brand', '40px Brand2', '40px NoSuchFamily', '40px "EB Garamond"'].map(width))
}
console.log(JSON.stringify(out))
`

macTest('a name registered over Helvetica, other spellings and setAlias on macOS', (t) => {
  const LATO = 47.63996887207031
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-3
  for (const renderer of ['portable', 'system']) {
    const check = (steps: string[], expected: (boolean | null)[]) => {
      const out = macProbe(HELVETICA_ALIAS_PROBE, {
        RENDERER: renderer,
        PROBE_STEPS: [...steps, 'state', 'rebuild', 'state', 'switch', 'state'].join(','),
      })
      for (const [i, row] of out.entries()) {
        if (!Array.isArray(row)) {
          t.true(row, `${renderer} ${steps}: setAlias`)
          continue
        }
        for (const [j, lato] of expected.entries()) {
          if (lato !== null) {
            t.is(near(row[j], LATO), lato, `${renderer} ${steps} row ${i}: ${row[j]}`)
          }
        }
      }
    }
    check(['register:helvetica'], [true, true, true, null, null])
    check(['register:HELVETICA'], [true, true, true, null, null])
    check(['register:Helvetica', 'alias:Helvetica:Brand', 'alias:Brand:Brand2'], [true, true, true, true, true])
    check(['register:helvetica', 'alias:Helvetica:Brand'], [true, true, true, true, null])
    check(['register:Helvetica', 'alias:Helvetica:Helvetica'], [true, true, true, null, null])
    check(['register:Helvetica', 'state', 'alias:Helvetica:HELVETICA'], [true, true, true, null, null])
  }
})

// An alias remembers the registration its face came from (through the chain,
// whatever spelling each name has): removing that font drops the aliases, so
// they do not move to another font registered as Helvetica (EB Garamond) or
// to the installed Helvetica. Removing the other font keeps them, and an
// alias of the installed Helvetica stays when a font registered after it is
// removed. Kept after a rebuild and a renderer switch.
macTest('an alias of a name registered over Helvetica follows its registration on macOS', (t) => {
  const LATO = 47.63996887207031
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-3
  const ALIASES = ['alias:Helvetica:Brand', 'alias:Brand:Brand2']
  const FILES = ['Lato-Regular.ttf', 'EBGaramond-Regular.ttf']
  for (const renderer of ['portable', 'system']) {
    const probe = (steps: string[]) => {
      const out = macProbe(HELVETICA_ALIAS_PROBE, {
        RENDERER: renderer,
        PROBE_STEPS: [...steps, 'state', 'rebuild', 'state', 'switch', 'state'].join(','),
      })
      t.true(
        out.filter((row: unknown) => !Array.isArray(row)).every((ok: boolean) => ok),
        `${renderer} ${steps}: setAlias`,
      )
      return out.filter((row: unknown) => Array.isArray(row))
    }
    const [installed] = probe([])
    for (const [lato, garamond] of [
      ['Helvetica', 'Helvetica'],
      ['helvetica', 'helvetica'],
      ['Helvetica', 'HELVETICA'],
      ['HELVETICA', 'Helvetica'],
    ]) {
      const registers = [`register:${lato}`, `register:${garamond}:EBGaramond-Regular.ttf`]
      const at = `${renderer} ${lato}, ${garamond}`
      const [before] = probe([...registers, ...ALIASES])
      t.true(near(before[3], before[0]), `${at}: Brand ${before[3]}, named ${before[0]}`)
      t.true(near(before[4], before[0]), `${at}: Brand2 ${before[4]}, named ${before[0]}`)
      const source = near(before[3], LATO) ? 0 : 1
      t.true(source === 0 || near(before[3], before[6]), `${at}: Brand ${before[3]}`)
      for (const [file, removed] of FILES.entries()) {
        for (const [i, row] of probe([...registers, ...ALIASES, `remove:${removed}`]).entries()) {
          t.true(near(row[0], file === 0 ? row[6] : LATO), `${at}, ${removed} removed, row ${i}: named ${row[0]}`)
          for (const j of [3, 4]) {
            const expected = file === source ? row[5] : before[3]
            t.true(near(row[j], expected), `${at}, ${removed} removed, row ${i}: ${row[j]}, expected ${expected}`)
          }
        }
      }
    }
    for (const register of ['register:Helvetica', 'register:helvetica']) {
      for (const [i, row] of probe([...ALIASES, register, 'remove']).entries()) {
        for (const j of [0, 3, 4]) {
          t.true(near(row[j], installed[0]), `${renderer} installed alias, ${register} removed, row ${i}: ${row[j]}`)
        }
      }
    }
  }
})

// hasVariations and getVariationAxes report the face that text naming the
// family draws: Roboto Mono (variable, wght) registered as Helvetica, any
// spelling, for every style. Kept after a rebuild and a renderer switch.
const HELVETICA_VARIATIONS_PROBE = `
const { join } = require('path')
const { GlobalFonts, createCanvas, setTextRenderer } = require('./index.js')
const { RENDERER, PROBE_NAME } = process.env
setTextRenderer(RENDERER)
const width = (font) => {
  const ctx = createCanvas(10, 10).getContext('2d')
  ctx.font = font
  return ctx.measureText('Ag').width
}
const QUERIES = [['Helvetica', 400], ['HELVETICA', 400], ['helvetica', 700]]
const state = () =>
  QUERIES.map(([name, weight]) => ({
    has: GlobalFonts.hasVariations(name, weight, 5, 0),
    axes: GlobalFonts.getVariationAxes(name, weight, 5, 0).map((axis) => axis.tag),
    width: width(weight + ' 40px "' + name + '"'),
  }))
const out = { states: [state()] }
GlobalFonts.registerFromPath(join('__test__', 'fonts', 'RobotoMono-VariableFont_wght.ttf'), PROBE_NAME)
out.robotoMono = [400, 700].map((weight) => width(weight + ' 40px "Roboto Mono"'))
out.states.push(state())
GlobalFonts.remove(GlobalFonts.registerFromPath(join('__test__', 'fonts', 'Oswald.ttf'), 'Unrelated'))
out.states.push(state())
setTextRenderer(RENDERER === 'system' ? 'portable' : 'system')
setTextRenderer(RENDERER)
out.states.push(state())
console.log(JSON.stringify(out))
`

macTest('variation queries of a name registered over Helvetica use the face text draws on macOS', (t) => {
  const WGHT = 0x77676874
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-3
  for (const renderer of ['portable', 'system']) {
    for (const name of ['Helvetica', 'helvetica']) {
      const out = macProbe(HELVETICA_VARIATIONS_PROBE, { RENDERER: renderer, PROBE_NAME: name })
      // The installed Helvetica has no axes.
      for (const query of out.states[0]) {
        t.false(query.has, `${renderer} ${name}: installed`)
      }
      for (const [i, queries] of out.states.slice(1).entries()) {
        for (const [j, query] of queries.entries()) {
          const at = `${renderer} ${name} state ${i + 1}, query ${j}`
          t.true(near(query.width, out.robotoMono[j === 2 ? 1 : 0]), `${at}: draws ${query.width}`)
          t.true(query.has, `${at}: hasVariations`)
          t.deepEqual(query.axes, [WGHT], `${at}: axes`)
        }
      }
    }
  }
})

// Fonts registered under two spellings of Helvetica follow the order of the
// registrations and setAlias calls, whatever spelling each used: EB Garamond
// as "helvetica", then Roboto Mono as "Helvetica" draws EB Garamond, as with
// Roboto Mono as "helvetica". convertSVGTextToPath uses the same face: Lato
// registered as Helvetica gives the path bytes of Lato. Kept after a rebuild
// and a renderer switch.
const HELVETICA_SPELLINGS_PROBE = `
const { join } = require('path')
const { GlobalFonts, createCanvas, setTextRenderer, convertSVGTextToPath } = require('./index.js')
const { RENDERER, PROBE_STEPS } = process.env
setTextRenderer(RENDERER)
const NAMES = ['Helvetica', 'helvetica', 'EB Garamond', 'Lato', 'Roboto Mono']
const width = (family) => {
  const ctx = createCanvas(10, 10).getContext('2d')
  ctx.font = '40px "' + family + '"'
  return ctx.measureText('Ag').width
}
const path = (family) =>
  convertSVGTextToPath(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60"><text x="5" y="45" font-size="40" font-family="' +
      family + '">Ag</text></svg>',
  ).toString('base64')
const out = { installedPath: path('Helvetica'), steps: [], states: [] }
for (const step of PROBE_STEPS.split(',')) {
  const [kind, a, b] = step.split(':')
  if (kind === 'register') out.steps.push(GlobalFonts.registerFromPath(join('__test__', 'fonts', b), a) !== null)
  else if (kind === 'alias') out.steps.push(GlobalFonts.setAlias(a, b))
  else if (kind === 'rebuild') GlobalFonts.remove(GlobalFonts.registerFromPath(join('__test__', 'fonts', 'Oswald.ttf'), 'Unrelated'))
  else if (kind === 'switch') {
    setTextRenderer(RENDERER === 'system' ? 'portable' : 'system')
    setTextRenderer(RENDERER)
  } else
    out.states.push({
      widths: NAMES.map(width),
      variations: NAMES.map((name) => GlobalFonts.hasVariations(name, 400, 5, 0)),
      paths: NAMES.map(path),
    })
}
console.log(JSON.stringify(out))
`

macTest('spellings of Helvetica: the face added last wins, and SVG paths use the drawn face on macOS', (t) => {
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-3
  const ROBOTO = 'RobotoMono-VariableFont_wght.ttf'
  for (const renderer of ['portable', 'system']) {
    const probe = (steps: string[]) => {
      const out = macProbe(HELVETICA_SPELLINGS_PROBE, {
        RENDERER: renderer,
        PROBE_STEPS: [...steps, 'state', 'rebuild', 'state', 'switch', 'state'].join(','),
      })
      t.true(
        out.steps.every((ok: boolean) => ok),
        `${renderer} ${steps}: ${out.steps}`,
      )
      t.is(out.states.length, 3)
      return out
    }
    for (const steps of [
      ['register:helvetica:EBGaramond-Regular.ttf', `register:Helvetica:${ROBOTO}`],
      ['register:Helvetica:EBGaramond-Regular.ttf', `register:helvetica:${ROBOTO}`],
      ['register:EB Garamond:EBGaramond-Regular.ttf', 'alias:EB Garamond:helvetica', `register:Helvetica:${ROBOTO}`],
    ]) {
      for (const [i, s] of probe(steps).states.entries()) {
        const at = `${renderer} ${steps} state ${i}`
        // Roboto Mono, added last (Chrome 157 lists the faces of one style
        // newest first, over every spelling of the family).
        t.false(near(s.widths[2], s.widths[4]), `${at}: EB Garamond ${s.widths[2]}, Roboto Mono ${s.widths[4]}`)
        for (const j of [0, 1]) {
          t.true(near(s.widths[j], s.widths[4]), `${at}: ${s.widths[j]}, Roboto Mono ${s.widths[4]}`)
          // Roboto Mono has a wght axis, EB Garamond none.
          t.true(s.variations[j], at)
          t.is(s.paths[j], s.paths[4], at)
        }
      }
    }
    const out = probe(['register:Helvetica:Lato-Regular.ttf'])
    for (const [i, s] of out.states.entries()) {
      const at = `${renderer} Lato as Helvetica, state ${i}`
      t.not(s.paths[3], out.installedPath, at)
      for (const j of [0, 1]) {
        t.true(near(s.widths[j], s.widths[3]), `${at}: ${s.widths[j]}, Lato ${s.widths[3]}`)
        t.is(s.paths[j], s.paths[3], at)
      }
    }
  }
})

const PRELOADED_NAMES_PROBE = `
const { copyFileSync, mkdtempSync } = require('fs')
const { tmpdir } = require('os')
const { join } = require('path')
const { GlobalFonts, createCanvas, setTextRenderer } = require('./index.js')
const { RENDERER } = process.env
setTextRenderer(RENDERER)
const width = ([font, lang]) => {
  const ctx = createCanvas(10, 10).getContext('2d')
  if (lang) ctx.lang = lang
  ctx.font = font
  return ctx.measureText('Ag').width
}
const fonts = [
  ['40px Brand'],
  ['40px Brand, -webkit-body', 'ja'],
  ['bold 40px Brand, -webkit-body', 'ja'],
  ['40px Helvetica'],
  ['40px Helvetica, -webkit-body', 'ja'],
  ['40px sans-serif'],
  ['40px Lato, -webkit-body', 'ja'],
  ['40px NoSuchFamily, -webkit-body', 'ja'],
]
const out = { before: fonts.map(width), states: [] }
const dir = mkdtempSync(join(tmpdir(), 'canvas-preloaded-'))
const file = join(dir, 'Lato-Regular.ttf')
copyFileSync(join('__test__', 'fonts', 'Lato-Regular.ttf'), file)
out.loaded = GlobalFonts.loadFontsFromDir(dir)
GlobalFonts.registerFromPath(file, 'Brand')
GlobalFonts.registerFromPath(file, 'Helvetica')
out.states.push(fonts.map(width))
GlobalFonts.remove(GlobalFonts.registerFromPath(join('__test__', 'fonts', 'Oswald.ttf'), 'Unrelated'))
out.states.push(fonts.map(width))
setTextRenderer(RENDERER === 'system' ? 'portable' : 'system')
setTextRenderer(RENDERER)
out.states.push(fonts.map(width))
console.log(JSON.stringify(out))
`

// Lato loaded by loadFontsFromDir, then registered again as Brand and as
// Helvetica: both names are FontFace names (lang ja "40px Brand,
// -webkit-body" draws Lato, not Hiragino), "40px sans-serif" is still the
// installed Helvetica, and the file's own family Lato stays installed (the
// standard font under -webkit-body). Right after the calls, after a rebuild
// and after a renderer switch.
macTest('names registered for a file loadFontsFromDir loaded are FontFace names on macOS', (t) => {
  const LATO = 47.63996887207031
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-3
  for (const renderer of ['portable', 'system']) {
    const out = macProbe(PRELOADED_NAMES_PROBE, { RENDERER: renderer })
    t.is(out.loaded, 1)
    t.false(near(out.before[5], LATO), `${renderer}: sans-serif ${out.before[5]}`)
    t.false(near(out.before[7], LATO), `${renderer}: standard ${out.before[7]}`)
    t.is(out.states.length, 3)
    for (const [i, row] of out.states.entries()) {
      const at = `${renderer} state ${i}`
      for (const j of [0, 1, 2, 3, 4]) {
        t.true(near(row[j], LATO), `${at}: ${j} ${row[j]}`)
      }
      t.true(near(row[5], out.before[5]), `${at}: sans-serif ${row[5]}, before ${out.before[5]}`)
      t.true(near(row[6], out.before[7]), `${at}: Lato, -webkit-body ${row[6]}, standard ${out.before[7]}`)
      t.true(near(row[7], out.before[7]), `${at}: standard ${row[7]}, before ${out.before[7]}`)
    }
  }
})

const REMOVE_ALL_PROBE = `
const { GlobalFonts, createCanvas, setTextRenderer } = require('./index.js')
const width = () => {
  const ctx = createCanvas(10, 10).getContext('2d')
  ctx.font = '20px Helvetica'
  return ctx.measureText('Hello').width
}
const out = { removed: GlobalFonts.removeAll(), families: [GlobalFonts.families.length], widths: [width()] }
setTextRenderer('system')
out.families.push(GlobalFonts.families.length)
out.widths.push(width())
setTextRenderer('portable')
out.families.push(GlobalFonts.families.length)
out.widths.push(width())
out.loaded = GlobalFonts.loadSystemFonts()
out.families.push(GlobalFonts.families.length)
console.log(JSON.stringify(out))
`

// GlobalFonts.removeAll() removes the installed fonts too; a switch does not
// bring them back, loadSystemFonts does. They still resolve by name in both
// modes, as without a switch.
macTest('installed fonts removed by removeAll stay removed across a switch on macOS', (t) => {
  const out = macProbe(REMOVE_ALL_PROBE)
  t.true(out.removed > 0)
  t.deepEqual(out.families.slice(0, 3), [0, 0, 0])
  for (const width of out.widths) {
    t.true(width > 0)
  }
  t.true(out.loaded > 0)
  t.true(out.families[3] > 0)
})

// The last test: no test above removed the fonts this file registers at the
// top (registerFromPath dedupes by path, so a test that registers the same
// file and removes its key removes them too).
test.serial("the spec's own fonts are still registered", (t) => {
  t.true(GlobalFonts.has('UsLato'))
  t.true(GlobalFonts.has('UsIosevka'))
})

const HELVETICA_FACE_ORDER_PROBE = `
const { join } = require('path')
const { GlobalFonts, createCanvas, setTextRenderer, convertSVGTextToPath } = require('./index.js')
const { RENDERER, PROBE_STEPS } = process.env
setTextRenderer(RENDERER)
const FILES = { Lato: 'Lato-Regular.ttf', Oswald: 'Oswald.ttf' }
const metrics = (font) => {
  const ctx = createCanvas(10, 10).getContext('2d')
  ctx.font = font
  const m = ctx.measureText('Ag')
  return [m.width, m.fontBoundingBoxAscent, m.fontBoundingBoxDescent]
}
const path = (family) =>
  convertSVGTextToPath(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60"><text x="5" y="45" font-size="40" font-family="' +
      family + '">Ag</text></svg>',
  ).toString('base64')
const NAMES = ['Helvetica', 'helvetica', 'HELVETICA', 'Arial', 'HelvAlias', 'NoSuchFamily']
const out = { steps: [], states: [] }
for (const step of PROBE_STEPS.split(',')) {
  const [kind, a, b] = step.split(':')
  if (kind === 'reg') out.steps.push(GlobalFonts.registerFromPath(join('__test__', 'fonts', FILES[a]), b) !== null)
  else if (kind === 'alias') out.steps.push(GlobalFonts.setAlias(a, b))
  else if (kind === 'rebuild') GlobalFonts.remove(GlobalFonts.registerFromPath(join('__test__', 'fonts', 'EBGaramond-Regular.ttf'), 'Unrelated'))
  else if (kind === 'switch') {
    setTextRenderer(RENDERER === 'system' ? 'portable' : 'system')
    setTextRenderer(RENDERER)
  } else
    out.states.push(
      Object.fromEntries(
        NAMES.map((name) => [name, { w: metrics('40px "' + name + '"'), wb: metrics('bold 40px "' + name + '"'), path: path(name) }]),
      ),
    )
}
console.log(JSON.stringify(out))
`

// Chrome 157 (fixtures/face-order.json, macOS rows): the face added last
// under an installed family's name draws, a setAlias name too
// (FontFace(alias, local(family))). The setAlias face is regular only, so
// bold is its synthetic bold, not the installed Helvetica Bold.
macTest('faces added under Helvetica: the one added last draws on macOS', (t) => {
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-3
  const FACE_ORDER = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'face-order.json'), 'utf8'))
  for (const renderer of ['portable', 'system']) {
    for (const key of ['helv-alias', 'helv-two']) {
      const row = FACE_ORDER.rows[key]
      const steps = row.steps.map((step: string[]) => step.join(':'))
      const out = macProbe(HELVETICA_FACE_ORDER_PROBE, {
        RENDERER: renderer,
        PROBE_STEPS: [...steps, 'state', 'rebuild', 'state', 'switch', 'state'].join(','),
      })
      t.true(
        out.steps.every((ok: boolean) => ok),
        `${renderer} ${key}: ${out.steps}`,
      )
      for (const [i, state] of out.states.entries()) {
        for (const name of ['Helvetica', 'helvetica', 'HELVETICA']) {
          const s = state[name]
          const at = `${renderer} ${key} ${name} state ${i}`
          for (const [j, value] of row.w.Ag.entries()) {
            t.true(near(s.w[j], value), `${at}: ${s.w}, Chrome ${row.w.Ag}`)
          }
          // Oswald is variable: Chrome does not vary a FontFace with no
          // weight descriptor for bold (a separate item).
          if (key === 'helv-alias') {
            for (const [j, value] of row.wb.Ag.entries()) {
              t.true(near(s.wb[j], value), `${at}: bold ${s.wb}, Chrome ${row.wb.Ag}`)
            }
            t.is(s.path, state.Arial.path, at)
          }
        }
      }
    }
  }
})

// A case-only spelling of installed Helvetica is Helvetica for SVG paths and
// setAlias, as for canvas text (Chrome 157: "helvetica" and "HELVETICA" draw
// Helvetica in canvas and SVG text, fixtures/text-fonts/family-spellings.json).
// And setAlias('Arial', 'Helvetica') with nothing else added keeps what S14
// made it (Chrome 157: Arial, made bold for bold: 48.92578125), now that the
// face added last wins.
macTest('case-only spellings of Helvetica are Helvetica for SVG paths and setAlias on macOS', (t) => {
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-3
  const SPELLINGS = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'text-fonts', 'family-spellings.json'), 'utf8'))
  for (const renderer of ['portable', 'system']) {
    const run = (steps: string[]) =>
      macProbe(HELVETICA_FACE_ORDER_PROBE, {
        RENDERER: renderer,
        PROBE_STEPS: [...steps, 'state', 'rebuild', 'state', 'switch', 'state'].join(','),
      })
    const spelled = run(['alias:helvetica:HelvAlias'])
    t.deepEqual(spelled.steps, [true], renderer)
    for (const [i, s] of spelled.states.entries()) {
      const at = `${renderer} state ${i}`
      for (const name of ['helvetica', 'HELVETICA']) {
        t.is(s[name].path, s.Helvetica.path, `${at}: ${name}`)
        t.true(near(s[name].w[0], SPELLINGS.installed[name].w), `${at}: ${name} ${s[name].w[0]}`)
        t.true(near(s[name].wb[0], SPELLINGS.installed[name].wb), `${at}: bold ${name} ${s[name].wb[0]}`)
      }
      t.not(s.Helvetica.path, s.NoSuchFamily.path, at)
      t.is(s.HelvAlias.path, s.Helvetica.path, `${at}: HelvAlias`)
      t.true(near(s.HelvAlias.w[0], s.Helvetica.w[0]), `${at}: HelvAlias ${s.HelvAlias.w[0]}`)
    }
    const aliased = run(['alias:Arial:Helvetica'])
    t.deepEqual(aliased.steps, [true], renderer)
    for (const [i, s] of aliased.states.entries()) {
      const at = `${renderer} setAlias('Arial', 'Helvetica') state ${i}`
      t.true(near(s.Helvetica.w[0], 48.92578125), `${at}: ${s.Helvetica.w[0]}`)
      t.true(near(s.Helvetica.wb[0], 48.92578125), `${at}: bold ${s.Helvetica.wb[0]}`)
    }
  }
})
