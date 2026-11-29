import { Context, Dict, I18n, Logger, Schema } from 'koishi'
import { DataService } from '@koishijs/console'
import { mkdir, readdir, readFile, writeFile } from 'fs/promises'
import { basename, dirname, resolve } from 'path'
import { dump, load } from 'js-yaml'

declare module '@koishijs/console' {
  namespace Console {
    interface Services {
      locales: DataService<Dict<I18n.Store>>
    }
  }

  interface Events {
    'l10n'(data: Dict<I18n.Store>): void
  }
}

const logger = new Logger('locales')

function isValidLocale(locale: string, baseDir: string | null) {
  if (!locale || locale === '.' || locale === '..') return false
  if (/[/\\\0]/.test(locale)) return false
  if (locale === '__proto__' || locale === 'constructor' || locale === 'prototype') return false
  if (baseDir) {
    const filename = resolve(baseDir, locale + '.yml')
    if (dirname(filename) !== baseDir || basename(filename) !== locale + '.yml') return false
  }
  return true
}

class LocaleProvider extends DataService<Dict<I18n.Store>> {
  constructor(ctx: Context, public config: Config) {
    super(ctx, 'locales', { authority: 4 })

    const update = ctx.debounce(() => this.refresh(), 0)
    ctx.on('internal/i18n', update)

    ctx.console.addEntry(process.env.KOISHI_BASE ? [
      process.env.KOISHI_BASE + '/dist/index.js',
      process.env.KOISHI_BASE + '/dist/style.css',
    ] : process.env.KOISHI_ENV === 'browser' ? [
      // @ts-ignore
      import.meta.url.replace(/\/src\/[^/]+$/, '/client/index.ts'),
    ] : {
      dev: resolve(__dirname, '../client/index.ts'),
      prod: resolve(__dirname, '../dist'),
    })

    ctx.console.addListener('l10n', async (data) => {
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Invalid locale data')
      }
      const baseDir = config.root.length ? resolve(ctx.baseDir, config.root[0]) : null
      const entries = Object.entries(data)
      for (const [locale] of entries) {
        if (!isValidLocale(locale, baseDir)) {
          throw new Error(`Invalid locale name: ${locale}`)
        }
      }
      if (baseDir) {
        await mkdir(baseDir, { recursive: true })
      }
      for (const [locale, store] of entries) {
        ctx.i18n.define('$' + locale, store)
        if (baseDir) {
          const content = dump(store)
          await writeFile(resolve(baseDir, locale + '.yml'), content)
        }
      }
    }, { authority: 4 })
  }

  async get() {
    return this.ctx.i18n._data
  }
}

export const name = 'locales'

export interface Config {
  root?: string[]
}

export const Config: Schema<Config> = Schema.object({
  root: Schema.union([
    Schema.array(Schema.path({
      filters: ['directory'],
      allowCreate: true,
    })),
    Schema.transform(String, (root) => [root]),
  ]).default(['data/locales', 'locales']).description('存放本地化文件的根目录。'),
})

export async function apply(ctx: Context, config: Config) {
  for (const root of config.root.slice().reverse()) {
    const folder = resolve(ctx.baseDir, root)
    await mkdir(folder, { recursive: true })
    const files = await readdir(folder)
    for (const file of files) {
      if (!file.endsWith('.yml')) continue
      logger.debug('loading locale %s', file)
      const content = await readFile(resolve(folder, file), 'utf8')
      ctx.i18n.define('$' + file.split('.')[0], load(content) as any)
    }
  }

  ctx.plugin(LocaleProvider, config)
}
