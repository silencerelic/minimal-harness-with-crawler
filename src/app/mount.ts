/**
 * Plugin-tree mounting for the launcher: read the YAML profile, resolve each
 * row against the config file, and activate it on one Cordis context.
 * @module @agent-crawler/app/mount
 */

import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context, Plugin } from '@deepseek-ai/cordis'
import yaml from 'js-yaml'
import { HarnessError } from '../core/error/index.ts'
import { isRecord } from '../core/util/guards.ts'
import { WebRuntime } from '../core/web/index.ts'

/** One plugin row from the Cordis config. */
interface EntrySpec {
  readonly id?: string
  readonly name: string
  readonly config?: unknown
}

/** Optional runtime overrides for profile rows, keyed by row id. */
export interface MountOptions {
  /**
   * Config merged over the matching row's `config`. Used by launchers that
   * receive a credential or endpoint at runtime instead of storing it in a
   * profile file.
   */
  readonly overrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}

/**
 * Load the config file and mount every enabled plugin in order.
 * @param ctx - context that will own the plugin tree.
 * @param configPath - absolute path to the Cordis profile.
 * @param options - optional runtime row config overrides.
 */
export async function mountTree(
  ctx: Context,
  configPath: string,
  options: MountOptions = {},
): Promise<void> {
  let text: string
  try {
    text = await readFile(configPath, 'utf8')
  } catch (error) {
    throw new HarnessError(
      `Cannot read config ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
      'CLI_CONFIG_READ',
      { cause: error },
    )
  }

  for (const entry of parseConfig(text, configPath)) {
    let namespace: unknown
    try {
      namespace = await import(resolvePluginSpecifier(entry.name, configPath))
    } catch (error) {
      throw new HarnessError(
        `Cannot load plugin "${entry.name}" from ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
        'CLI_PLUGIN_IMPORT',
        { cause: error },
      )
    }
    const plugin = selectPlugin(namespace, entry.name)
    await ctx.plugin(plugin, mergeOverride(entry, options.overrides))
  }

  // Provider plugins register after `ctx.web`; validate configured ids once the
  // whole tree is live so a typo fails at startup instead of mid-turn.
  const web: unknown = ctx.get('web')
  if (web instanceof WebRuntime) web.validate()
}

/** Resolve relative plugin rows against the config file, not this module. */
function resolvePluginSpecifier(name: string, configPath: string): string {
  if (isAbsolute(name)) return pathToFileURL(name).href
  if (name.startsWith('.')) {
    return pathToFileURL(resolve(dirname(configPath), name)).href
  }
  return name
}

/** Parse the top-level Cordis entry list. */
function parseConfig(text: string, file: string): EntrySpec[] {
  let data: unknown
  try {
    data = yaml.load(text)
  } catch (error) {
    throw new HarnessError(
      `Cannot parse ${file}: ${error instanceof Error ? error.message : String(error)}`,
      'CLI_CONFIG_PARSE',
      { cause: error },
    )
  }
  if (!Array.isArray(data)) {
    throw new HarnessError(`${file} must contain a top-level list of plugin entries`, 'CLI_CONFIG_SHAPE')
  }

  const entries: EntrySpec[] = []
  data.forEach((row, index) => {
    if (!isRecord(row)) {
      throw new HarnessError(`${file}: entry ${index + 1} must be a mapping`, 'CLI_CONFIG_SHAPE')
    }
    const name = row.name
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new HarnessError(`${file}: entry ${index + 1} needs a non-empty name`, 'CLI_CONFIG_SHAPE')
    }
    const id = typeof row.id === 'string' && row.id.trim().length > 0 ? row.id.trim() : undefined
    if (row.disabled === true) return
    entries.push({
      ...(id === undefined ? {} : { id }),
      name,
      config: row.config,
    })
  })
  return entries
}

/** Merge a runtime override over one row's declared config. */
function mergeOverride(
  entry: EntrySpec,
  overrides: MountOptions['overrides'],
): unknown {
  if (entry.id === undefined || overrides === undefined) return entry.config
  const override = overrides[entry.id]
  if (override === undefined) return entry.config
  if (entry.config === undefined) return override
  if (!isRecord(entry.config)) {
    throw new HarnessError(
      `Cannot override config for row "${entry.id}": declared config is not a mapping`,
      'CLI_CONFIG_SHAPE',
    )
  }
  return { ...entry.config, ...override }
}

/** Choose the plugin export from a loaded module namespace. */
function selectPlugin(namespace: unknown, specifier: string): Plugin {
  if (!isRecord(namespace)) {
    throw new HarnessError(`Plugin module "${specifier}" has no usable export`, 'CLI_PLUGIN_SHAPE')
  }
  const candidate = 'default' in namespace ? namespace.default : namespace
  if (typeof candidate === 'function') return candidate as unknown as Plugin
  if (isRecord(candidate) && typeof candidate.apply === 'function') return candidate as unknown as Plugin
  throw new HarnessError(`Plugin module "${specifier}" does not export a Cordis plugin`, 'CLI_PLUGIN_SHAPE')
}
