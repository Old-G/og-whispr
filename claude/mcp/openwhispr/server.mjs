#!/usr/bin/env node
// OpenWhispr meetings for Claude: a read-only MCP server (stdio, no dependencies) over the running
// OpenWhispr app's local API. The port and token are re-read from ~/.openwhispr/cli-bridge.json on
// every call, because the app issues a new token each launch.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const BRIDGE = join(homedir(), '.openwhispr', 'cli-bridge.json')
// A 2-hour meeting is ~150k characters of plain text: hand it out in pages Claude can read whole.
const PAGE = 40_000

const TOOLS = [
  {
    name: 'list_meetings',
    description:
      'Recent OpenWhispr meeting notes, newest first: id, title, date, participants, duration, and whether a transcript/summary exists. Use get_note for the text.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 } }
    }
  },
  {
    name: 'get_note',
    description:
      'One OpenWhispr note by id: title, participants, the AI summary, the notes and the transcript ("h:mm:ss speaker: text"; "me" is the owner of the recording). A long transcript comes in pages: while transcript_next_offset is not null, call again with that offset.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: ['integer', 'string'] }, offset: { type: 'integer', minimum: 0, default: 0 } },
      required: ['id']
    }
  },
  {
    name: 'search_notes',
    description: 'Full-text search over OpenWhispr notes and meetings.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 }
      },
      required: ['q']
    }
  },
  {
    name: 'list_dictations',
    description: 'Recent OpenWhispr dictations (voice-to-text), newest first.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 } }
    }
  }
]

async function api(path) {
  let bridge
  try {
    bridge = JSON.parse(readFileSync(BRIDGE, 'utf8'))
  } catch {
    throw new Error('OpenWhispr is not running (no ~/.openwhispr/cli-bridge.json). Open the app and try again.')
  }
  const response = await fetch(`http://127.0.0.1:${bridge.port}${path}`, {
    headers: { Authorization: `Bearer ${bridge.token}` },
    signal: AbortSignal.timeout(10_000)
  })
  if (!response.ok) {
    throw new Error(`OpenWhispr answered ${response.status} for ${path.split('?')[0]}`)
  }
  return (await response.json()).data
}

const clamp = (value, fallback, max) =>
  Math.max(1, Math.min(Number.isInteger(value) ? value : fallback, max))

function summary(note) {
  return {
    id: note.id,
    title: note.title,
    created_at: note.created_at,
    participants: note.participants ?? null,
    duration_seconds: note.audio_duration_seconds ?? null,
    has_transcript: Boolean(note.transcript),
    has_summary: Boolean(note.enhanced_content),
    has_notes: Boolean(note.content)
  }
}

const clock = (s) => {
  const t = Math.max(0, Math.round(s))
  return `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`
}

// The app stores a transcript as a JSON array of segments (or, in old notes, as plain text).
function plainTranscript(raw) {
  let segments
  try {
    segments = JSON.parse(raw)
  } catch {
    return raw
  }
  if (!Array.isArray(segments)) return raw
  return segments
    .map((s) => {
      const who = s.speakerName || (s.source === 'mic' || s.speaker === 'you' ? 'me' : s.speaker || 'other')
      return `${Number.isFinite(s.timestamp) ? clock(s.timestamp) + ' ' : ''}${who}: ${s.text}`
    })
    .join('\n')
}

async function call(name, args = {}) {
  switch (name) {
    case 'list_meetings': {
      const notes = await api(`/v1/notes/list?note_type=meeting&limit=${clamp(args.limit, 10, 50)}`)
      return notes.map(summary)
    }
    case 'get_note': {
      const note = await api(`/v1/notes/${encodeURIComponent(String(args.id))}`)
      const text = plainTranscript(note.transcript ?? '')
      const from = Math.max(0, Number(args.offset) || 0)
      const page = {
        transcript: text.slice(from, from + PAGE) || null,
        transcript_length: text.length,
        transcript_next_offset: from + PAGE < text.length ? from + PAGE : null
      }
      if (from) return { id: note.id, ...page }
      return { ...summary(note), summary: note.enhanced_content ?? null, notes: note.content ?? null, ...page }
    }
    case 'search_notes': {
      const q = encodeURIComponent(String(args.q ?? ''))
      const notes = await api(`/v1/notes/search?q=${q}&limit=${clamp(args.limit, 10, 50)}`)
      return notes.map(summary)
    }
    case 'list_dictations': {
      const rows = await api(`/v1/transcriptions/list?limit=${clamp(args.limit, 20, 100)}`)
      return rows.map((row) => ({ id: row.id, created_at: row.created_at, text: row.text }))
    }
    default:
      throw new Error(`Unknown tool ${name}`)
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = request
  if (id === undefined) {
    return
  }
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'openwhispr', version: '1.0.0' }
      }
    })
  } else if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
  } else if (method === 'tools/call') {
    try {
      const result = await call(params?.name, params?.arguments)
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      })
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: String(error?.message ?? error) }] }
      })
    }
  } else if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} })
  } else {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
})
