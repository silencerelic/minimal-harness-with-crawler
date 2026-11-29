/**
 * Optional preset registry. Presets are complete Cordis profiles; this module
 * only resolves an id to one profile file. It does not move, merge, or rewrite
 * the existing root profiles.
 * @module @agent-crawler/app/presets
 */

import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { HarnessError } from '../core/error/index.ts'
import { isRecord } from '../core/util/guards.ts'

/** One selectable preset. */
export interface PresetInfo {
  readonly id: string
  readonly file: string
  readonly description?: string
  readonly requires?: readonly string[]
  readonly isDefault: boolean
}

interface PresetEntry {
  readonly file: string
  readonly description?: string
  readonly requires?: readonly string[]
}

interface PresetIndex {
  readonly default?: string
  readonly presets: Readonly<Record<string, PresetEntry>>
}

const PRESET_ID = /^[a-z0-9][a-z0-9._-]*$/
const INDEX_FILE = 'index.yml'

/** Directory containing `index.yml` and self-contained preset files. */
export function presetsDirectory(): string {
  return fileURLToPath(new URL('../../presets/', import.meta.url))
}

/** List registered presets in stable id order. */
export async function listPresets(): Promise<PresetInfo[]> {
  const index = await loadIndex()
  return Object.entries(index.presets)
    .map(([id, entry]): PresetInfo => ({
      id,
      file: entry.file,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      ...(entry.requires === undefined ? {} : { requires: entry.requires }),
      isDefault: id === index.default,
    }))
    .sort((left, right) => left.id.localeCompare(right.id))
}

/**
 * Resolve one preset id to an absolute profile path.
 * @param id - preset id from `presets/index.yml`.
 * @returns the profile file path.
 */
export async function resolvePreset(id: string): Promise<string> {
  if (!PRESET_ID.test(id)) {
    throw new HarnessError(`Invalid preset id "${id}"`, 'PRESET_INVALID_NAME')
  }
  const index = await loadIndex()
  const entry = index.presets[id]
  if (entry === undefined) {
    const available = Object.keys(index.presets).sort().join(', ')
    throw new HarnessError(
      `Unknown preset "${id}"; available preset(s): ${available}`,
      'PRESET_NOT_FOUND',
    )
  }
  const path = resolve(presetsDirectory(), entry.file)
  try {
    await stat(path)
  } catch (error) {
    throw new HarnessError(
      `Preset "${id}" points to a missing profile: ${path}`,
      'PRESET_FILE_MISSING',
      { cause: error },
    )
  }
  return path
}

/** Render the `--list-presets` output. */
export async function formatPresetList(): Promise<string> {
  const presets = await listPresets()
  if (presets.length === 0) return 'No presets are registered.'
  const defaultId = presets.find((preset) => preset.isDefault)?.id
  const idWidth = Math.max(...presets.map((preset) => preset.id.length))
  const lines = [defaultId === undefined ? 'Presets:' : `Presets (default: ${defaultId}):`]
  for (const preset of presets) {
    const marker = preset.isDefault ? '*' : ' '
    const description = preset.description === undefined ? '' : `  ${preset.description}`
    lines.push(`${marker} ${preset.id.padEnd(idWidth)}${description}`.trimEnd())
    if (preset.requires !== undefined && preset.requires.length > 0) {
      lines.push(`${' '.repeat(idWidth + 4)}requires: ${preset.requires.join(', ')}`)
    }
  }
  return lines.join('\n')
}

/** Read and validate the registry. */
async function loadIndex(): Promise<PresetIndex> {
  const file = resolve(presetsDirectory(), INDEX_FILE)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    throw new HarnessError(`Cannot read preset index ${file}`, 'PRESET_INDEX_READ', { cause: error })
  }

  let data: unknown
  try {
    data = yaml.load(text)
  } catch (error) {
    throw new HarnessError(`Cannot parse preset index ${file}`, 'PRESET_INDEX_INVALID', { cause: error })
  }
  if (!isRecord(data) || !isRecord(data.presets)) {
    throw new HarnessError('presets/index.yml must contain a "presets" mapping', 'PRESET_INDEX_INVALID')
  }

  const presets: Record<string, PresetEntry> = {}
  for (const [id, raw] of Object.entries(data.presets)) {
    if (!PRESET_ID.test(id)) {
      throw new HarnessError(`Invalid preset id "${id}" in presets/index.yml`, 'PRESET_INDEX_INVALID')
    }
    if (!isRecord(raw) || typeof raw.file !== 'string' || raw.file.trim().length === 0) {
      throw new HarnessError(`Preset "${id}" needs a non-empty file`, 'PRESET_INDEX_INVALID')
    }
    if (raw.description !== undefined && typeof raw.description !== 'string') {
      throw new HarnessError(`Preset "${id}" description must be a string`, 'PRESET_INDEX_INVALID')
    }
    let requires: string[] | undefined
    if (raw.requires !== undefined) {
      if (!Array.isArray(raw.requires)) {
        throw new HarnessError(`Preset "${id}" requires must be a string list`, 'PRESET_INDEX_INVALID')
      }
      requires = raw.requires.map((value) => {
        if (typeof value !== 'string') {
          throw new HarnessError(`Preset "${id}" requires must be a string list`, 'PRESET_INDEX_INVALID')
        }
        return value
      })
    }
    presets[id] = {
      file: raw.file,
      ...(raw.description === undefined ? {} : { description: raw.description }),
      ...(requires === undefined ? {} : { requires }),
    }
  }

  const defaultId = data.default
  if (defaultId !== undefined && typeof defaultId !== 'string') {
    throw new HarnessError('presets/index.yml default must be a preset id', 'PRESET_INDEX_INVALID')
  }
  if (typeof defaultId === 'string' && presets[defaultId] === undefined) {
    throw new HarnessError(`Default preset "${defaultId}" is not registered`, 'PRESET_INDEX_INVALID')
  }
  return {
    ...(typeof defaultId === 'string' ? { default: defaultId } : {}),
    presets,
  }
}
