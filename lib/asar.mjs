// Patch an Electron app.asar in place without repacking.
// Each changed file is appended to the end of the archive and its header entry is re-pointed at
// the new bytes; everything else stays untouched. Works the same on macOS and Windows (the app's
// EnableEmbeddedAsarIntegrityValidation fuse is off, so the header hash is not checked).
import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync, renameSync, statSync, writeSync } from 'node:fs'

const BLOCK = 4 * 1024 * 1024

export function readHeader(path) {
  const fd = openSync(path, 'r')
  try {
    const sizeBuf = Buffer.alloc(8)
    readSync(fd, sizeBuf, 0, 8, 0)
    const headerSize = sizeBuf.readUInt32LE(4)
    const pickle = Buffer.alloc(headerSize)
    readSync(fd, pickle, 0, headerSize, 8)
    const strLen = pickle.readUInt32LE(4)
    const header = JSON.parse(pickle.subarray(8, 8 + strLen).toString('utf8'))
    return { header, dataStart: 8 + headerSize }
  } finally {
    closeSync(fd)
  }
}

function buildHeader(header) {
  const s = Buffer.from(JSON.stringify(header), 'utf8')
  const pad = (4 - (s.length % 4)) % 4
  const payload = Buffer.concat([u32(s.length), s, Buffer.alloc(pad)])
  const pickle = Buffer.concat([u32(payload.length), payload])
  return Buffer.concat([u32(4), u32(pickle.length), pickle])
}

const u32 = (n) => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}

export function* listFiles(node, prefix = '') {
  for (const [name, child] of Object.entries(node.files || {})) {
    const p = prefix + name
    if (child.files) yield* listFiles(child, p + '/')
    else yield [p, child]
  }
}

export function entry(header, rel) {
  let node = header
  for (const part of rel.split('/')) node = node.files[part]
  return node
}

export function readFile(path, dataStart, ent) {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(ent.size)
    readSync(fd, buf, 0, ent.size, dataStart + Number(ent.offset))
    return buf
  } finally {
    closeSync(fd)
  }
}

function integrity(data) {
  const blocks = []
  for (let i = 0; i < Math.max(data.length, 1); i += BLOCK) {
    blocks.push(createHash('sha256').update(data.subarray(i, i + BLOCK)).digest('hex'))
  }
  return { algorithm: 'SHA256', hash: createHash('sha256').update(data).digest('hex'), blockSize: BLOCK, blocks }
}

// changes: [{ rel, data: Buffer }]. Writes a temp copy, then swaps it in.
export function writePatched(path, changes) {
  const { header, dataStart } = readHeader(path)
  let dataSize = statSync(path).size - dataStart
  for (const { rel, data } of changes) {
    const ent = entry(header, rel)
    ent.offset = String(dataSize)
    ent.size = data.length
    ent.integrity = integrity(data)
    dataSize += data.length
  }
  const tmp = path + '.ogpatch-tmp'
  const src = openSync(path, 'r')
  const dst = openSync(tmp, 'w')
  try {
    writeSync(dst, buildHeader(header))
    const buf = Buffer.alloc(BLOCK)
    let pos = dataStart
    for (;;) {
      const n = readSync(src, buf, 0, BLOCK, pos)
      if (!n) break
      writeSync(dst, buf, 0, n)
      pos += n
    }
    for (const { data } of changes) writeSync(dst, data)
  } finally {
    closeSync(src)
    closeSync(dst)
  }
  renameSync(tmp, path)
}
