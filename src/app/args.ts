/**
 * Launcher argument parsing. This module owns the command-line contract only;
 * mounting plugins and rendering transcripts live in sibling modules.
 * @module @agent-crawler/app/args
 */

import { HarnessError } from '../core/error/index.ts'

/** Parsed command-line options. */
export interface CliOptions {
  /** Path to the Cordis config file. */
  readonly configPath: string
  /** One-shot task text, when supplied. */
  readonly prompt?: string
  /** Local image attached to a one-shot prompt, when supplied. */
  readonly image?: string
  /** Topic for the model-free crawl command, when supplied. */
  readonly crawl?: string
  /** Host restriction for the model-free crawl command. */
  readonly site?: string
  /** Per-run document cap for the model-free crawl command. */
  readonly maxPages?: number
  /** Preset id to resolve through presets/index.yml. */
  readonly preset?: string
  /** List registered presets and exit. */
  readonly listPresets?: boolean
  /** Force the line REPL instead of the full-screen TUI. */
  readonly plain?: boolean
  /** Print usage and exit successfully. */
  readonly help?: boolean
}

/** Default config file for agent turns, resolved against the process cwd. */
export const DEFAULT_CONFIG_PATH = 'profiles/cordis.yml'

/** Default config file for the direct crawl command. */
export const DEFAULT_CRAWL_CONFIG_PATH = 'profiles/cordis.crawl.yml'

/** First argument that selects the model-free crawl command. */
export const CRAWL_COMMAND = 'crawl'

/**
 * Parse launcher arguments.
 * @param argv - arguments after the executable name.
 * @returns resolved options.
 */
export function parseArgs(argv: readonly string[]): CliOptions {
  const crawlMode = argv[0] === CRAWL_COMMAND
  let configPath = crawlMode ? DEFAULT_CRAWL_CONFIG_PATH : DEFAULT_CONFIG_PATH
  let help = false
  let plain = false
  let preset: string | undefined
  let listPresets = false
  let configGiven = false
  let image: string | undefined
  let site: string | undefined
  let maxPages: number | undefined
  const positionals: string[] = []

  for (let index = crawlMode ? 1 : 0; index < argv.length; index++) {
    const arg = argv[index]!
    switch (arg) {
      case '--config': {
        const value = argv[++index]
        if (value === undefined || value.length === 0) {
          throw new HarnessError('--config requires a file path', 'CLI_INVALID_ARGS')
        }
        configPath = value
        configGiven = true
        break
      }
      case '--preset': {
        const value = argv[++index]
        if (value === undefined || value.length === 0) {
          throw new HarnessError('--preset requires a preset id', 'CLI_INVALID_ARGS')
        }
        preset = value
        break
      }
      case '--list-presets': {
        listPresets = true
        break
      }
      case '--prompt': {
        if (crawlMode) {
          throw new HarnessError('--prompt cannot be combined with the crawl command', 'CLI_INVALID_ARGS')
        }
        const value = argv[++index]
        if (value === undefined || value.length === 0) {
          throw new HarnessError('--prompt requires text', 'CLI_INVALID_ARGS')
        }
        positionals.push(value)
        break
      }
      case '--image': {
        if (crawlMode) {
          throw new HarnessError('--image is only valid in agent mode', 'CLI_INVALID_ARGS')
        }
        const value = argv[++index]
        if (value === undefined || value.trim().length === 0) {
          throw new HarnessError('--image requires a file path', 'CLI_INVALID_ARGS')
        }
        if (image !== undefined) {
          throw new HarnessError('--image may be given at most once', 'CLI_INVALID_ARGS')
        }
        image = value
        break
      }
      case '--site': {
        if (!crawlMode) {
          throw new HarnessError('--site is only valid with the crawl command', 'CLI_INVALID_ARGS')
        }
        const value = argv[++index]
        if (value === undefined || value.trim().length === 0) {
          throw new HarnessError('--site requires a host or URL', 'CLI_INVALID_ARGS')
        }
        site = value
        break
      }
      case '--max-pages': {
        if (!crawlMode) {
          throw new HarnessError('--max-pages is only valid with the crawl command', 'CLI_INVALID_ARGS')
        }
        const value = argv[++index]
        if (value === undefined || !/^[1-9]\d*$/.test(value)) {
          throw new HarnessError('--max-pages requires a positive integer', 'CLI_INVALID_ARGS')
        }
        maxPages = Number(value)
        break
      }
      case '--plain': {
        if (crawlMode) {
          throw new HarnessError('--plain is only valid in interactive mode', 'CLI_INVALID_ARGS')
        }
        plain = true
        break
      }
      case '--help':
      case '-h': {
        help = true
        break
      }
      default: {
        if (arg.startsWith('-')) {
          throw new HarnessError(`Unknown option: ${arg}`, 'CLI_INVALID_ARGS')
        }
        positionals.push(arg)
      }
    }
  }

  if (preset !== undefined && configGiven) {
    throw new HarnessError('--preset and --config cannot be combined', 'CLI_INVALID_ARGS')
  }

  const text = positionals.length > 0 ? positionals.join(' ') : undefined
  if (image !== undefined && text === undefined && !help && !listPresets) {
    throw new HarnessError(
      '--image requires a prompt; use --prompt <text> or positional text',
      'CLI_INVALID_ARGS',
    )
  }
  const options: CliOptions = {
    ...(preset === undefined ? {} : { preset }),
    ...(listPresets ? { listPresets: true } : {}),
    ...(image === undefined ? {} : { image }),
    configPath,
    ...(plain ? { plain: true } : {}),
    ...(help ? { help: true } : {}),
    ...(site === undefined ? {} : { site }),
    ...(maxPages === undefined ? {} : { maxPages }),
  }
  if (text === undefined) return options
  return crawlMode ? { ...options, crawl: text } : { ...options, prompt: text }
}

/** Print the launcher's usage text. */
export function printUsage(): void {
  console.log([
    'Usage: acd [--config <path> | --preset <name>]',
    '       acd [--config <path> | --preset <name>] --prompt <text>',
    '       acd [--config <path> | --preset <name>] <text>',
    `       acd ${CRAWL_COMMAND} [--config <path> | --preset <name>] [--site <host>] [--max-pages <n>] <topic>`,
    '',
    'Commands:',
    `  ${CRAWL_COMMAND}            Crawl one topic without a model call`,
    '',
    'Options:',
    `  --config <path>  Cordis config file (default: ${DEFAULT_CONFIG_PATH}; crawl: ${DEFAULT_CRAWL_CONFIG_PATH})`,
    '  --prompt <text>  One-shot task text; omit to start an interactive conversation',
    '  --image <path>   Attach one image to a one-shot prompt (PNG/JPEG/WebP/GIF)',
    '  --plain          Use the line REPL instead of the full-screen TUI',
    '  --site <host>    Restrict the crawl to a host and its subdomains',
    '  --max-pages <n>  Override the crawl document cap (1-500)',
    '  -h, --help       Show this help',
    '',
    'Environment:',
    '  DEEPSEEK_API_KEY     Credential for the DeepSeek model and search profile',
    '  TAVILY_API_KEY       Credential for the Tavily search provider',
    '  BRAVE_SEARCH_API_KEY Credential for the Brave search provider',
    '  SERPER_API_KEY       Credential for the Serper search provider',
    '  FIRECRAWL_API_KEY    Optional credential for the Firecrawl fetch provider',
  ].join('\n'))
}
