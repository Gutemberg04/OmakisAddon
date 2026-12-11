'use strict'

const { addonBuilder } = require('stremio-addon-sdk')

const config = require('./config')
const scraper = require('./scraper')
const resolver = require('./resolver')
const fenixflix = require('./fenixflix')
const pkg = require('../package.json')

function isSeriesType(type) {
  return type === 'series' || type === 'tv'
}

const manifest = {
  id: 'org.animesdigital.stremio',
  version: pkg.version,
  name: 'OmakisAddon',
  description:
    'OmakisAddon — assista aos animes, doramas e filmes do site Animes Digital (animesdigital.org) ' +
    'direto no Stremio. Catálogo "Novos Episódios" misturado com o FenixFlix, busca e players em HLS/MP4. ' +
    'Addon não oficial, sem vínculo com os sites.',
  logo: `${config.PUBLIC_URL}/logo.svg`,
  // "tv" é o tipo que alguns clientes (Nuvio) usam para séries. Declaramos os
  // dois para que o addon nunca seja filtrado na hora de buscar as fontes.
  // "movie" serve para filmes do site abertos a partir de catálogos externos.
  types: ['series', 'tv', 'movie'],
  resources: [
    { name: 'catalog', types: ['series', 'tv'] },
    { name: 'meta', types: ['series', 'tv', 'movie'] },
    { name: 'stream', types: ['series', 'tv', 'movie'] }
  ],
  // Sem `idPrefixes`: assim o cliente consulta o addon também para títulos
  // abertos em catálogos de terceiros (IDs do IMDb, TMDB, Kitsu, AniList...).
  // O handler de stream traduz esses IDs para o slug do site.
  catalogs: [
    {
      type: 'series',
      id: 'mix-new',
      name: 'Novos Episódios',
      extra: [{ name: 'skip', isRequired: false }]
    },
    {
      type: 'series',
      id: 'search',
      name: 'Buscar Animes',
      extra: [{ name: 'search', isRequired: true }]
    }
  ],
  behaviorHints: {
    adult: false
  }
}

const builder = new addonBuilder(manifest)

// ---------------------------------------------------------------------------
// Catálogo
// ---------------------------------------------------------------------------

const MIX_NEW_LIMIT = 60

/** Chave usada para reconhecer o mesmo título em fontes diferentes. */
function titleKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\((?:19|20)\d{2}\)/g, ' ')
    .replace(/\b(dublado|legendado|dub|leg)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Mistura listas alternando os itens (fonte A, fonte B, fonte A...) e remove
 * os títulos repetidos. Assim nenhuma fonte aparece toda no começo da lista.
 */
function interleaveByTitle(groups, limit = MIX_NEW_LIMIT) {
  const items = []
  const seen = new Set()
  const longest = groups.reduce((max, group) => Math.max(max, group.length), 0)

  for (let index = 0; index < longest && items.length < limit; index++) {
    for (const group of groups) {
      const item = group[index]
      if (!item) continue

      const key = titleKey(item.name)
      if (!key || seen.has(key)) continue

      seen.add(key)
      items.push(item)

      if (items.length >= limit) break
    }
  }

  return items
}

/** "Novos Episódios" = Últimos Animes (site) + Novos Episódios (FenixFlix). */
async function getMixedNewEpisodes(skip = 0) {
  const [siteItems, fenixItems] = await Promise.all([
    scraper.getLatest(0).catch((error) => {
      console.warn('[animesdigital] catálogo indisponível:', error.message)
      return []
    }),
    fenixflix.getNewEpisodes().catch((error) => {
      console.warn('[fenixflix] catálogo indisponível:', error.message)
      return []
    })
  ])

  const mixed = interleaveByTitle([siteItems, fenixItems])
  return skip > 0 ? mixed.slice(skip) : mixed
}

builder.defineCatalogHandler(async ({ type, id, extra = {} }) => {
  const skip = Math.max(0, Number(extra.skip) || 0)

  if (!isSeriesType(type)) return { metas: [] }

  try {
    if (id === 'mix-new') {
      return { metas: await getMixedNewEpisodes(skip) }
    }

    if (id === 'search') {
      const term = String(extra.search || '').trim()
      if (!term) return { metas: [] }
      return { metas: await scraper.search(term, skip) }
    }

    return { metas: [] }
  } catch (error) {
    console.error(`[animesdigital] erro no catálogo "${id}":`, error.message)
    return { metas: [] }
  }
})

// ---------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------

builder.defineMetaHandler(async ({ type, id }) => {
  const normalized = String(id || '').trim()

  if (normalized.startsWith('ad:anime:')) {
    if (!isSeriesType(type)) return { meta: null }

    // Alguns clientes acrescentam "temporada:episódio" ao id do anime.
    const slug = normalized.slice('ad:anime:'.length).replace(/:\d+:\d+$/, '')

    try {
      return { meta: await scraper.getMeta(slug) }
    } catch (error) {
      console.error(`[animesdigital] erro no meta "${slug}":`, error.message)
      return { meta: null }
    }
  }

  // IDs de outros catálogos: usamos o meta do FenixFlix (em PT-BR), que
  // costuma ser mais completo para os títulos que ele lista.
  if (!isSeriesType(type) && type !== 'movie') return { meta: null }
  if (!fenixflix.enabled) return { meta: null }

  const meta = await fenixflix.getMeta(type, normalized)
  return { meta }
})

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

/**
 * Alguns clientes (Nuvio, forks do Stremio) montam o id do conteúdo de formas
 * diferentes da que declaramos no meta, por exemplo:
 *   ad:ep:139556:1:1    (id do vídeo + temporada + episódio)
 *   ad:anime:slug:1:3   (id do anime + temporada + episódio)
 * Aceitamos essas variações para não devolver "nenhuma fonte" só por causa
 * do formato do id.
 */
function parseStreamId(rawId) {
  const id = String(rawId || '').trim()
  if (!id) return null

  const animeWithEpisode = id.match(/^ad:anime:(.+?):(\d+):(\d+)$/i)
  if (animeWithEpisode) {
    return {
      kind: 'anime',
      slug: animeWithEpisode[1],
      season: Number(animeWithEpisode[2]),
      episode: Number(animeWithEpisode[3])
    }
  }

  if (id.startsWith('ad:anime:')) {
    return { kind: 'anime', slug: id.slice('ad:anime:'.length) }
  }

  if (id.startsWith('ad:ep:')) {
    const videoId = id.slice('ad:ep:'.length).replace(/:\d+:\d+$/, '')
    return videoId ? { kind: 'episode', videoId } : null
  }

  return null
}

async function streamsForAnimeId(target) {
  const meta = await scraper.getMeta(target.slug)
  if (!meta || !Array.isArray(meta.videos) || !meta.videos.length) return []

  const video = target.season
    ? meta.videos.find(
        (item) => item.season === target.season && item.episode === target.episode
      )
    : meta.videos[0]

  if (!video || typeof video.id !== 'string') return []

  return scraper.getStreams(video.id.slice('ad:ep:'.length))
}

// Prefixos de IDs externos que o resolver sabe traduzir para o site.
// IDs internos do FenixFlix (zeusanime*, dramabox:...) não passam por ele.
const EXTERNAL_ID_PREFIXES = /^(tt\d|tmdb:|kitsu:|mal:|anilist:|anidb:)/i

const QUALITY_TIERS = [
  [/\b(4k|2160p?|uhd)\b/i, 2160],
  [/\b(1440p?|qhd)\b/i, 1440],
  [/\b(1080p?|full\s*hd|fullhd|fhd)\b/i, 1080],
  [/\b(720p?|hd)\b/i, 720],
  [/\b(480p?)\b/i, 480],
  [/\b(360p?|sd)\b/i, 360],
  [/\b(cam)\b/i, 100]
]

/** Nota de qualidade aproximada, só para ordenar as fontes na lista. */
function streamQuality(stream) {
  const haystack = [
    stream.name,
    stream.title,
    stream.behaviorHints && stream.behaviorHints.filename
  ]
    .filter(Boolean)
    .join(' ')

  for (const [pattern, score] of QUALITY_TIERS) {
    if (pattern.test(haystack)) return score
  }
  return 0
}

/**
 * Troca a marca exibida nas fontes do FenixFlix pela do OmakisAddon.
 * A qualidade (4K/1080p/720p...) continua visível na descrição.
 */
function normalizeStreamBrand(stream) {
  if (!stream) return stream

  const name = String(stream.name || '')
  const title = String(stream.title || '')
  if (!/fenix\s*flix/i.test(name) && !/fenix\s*flix/i.test(title)) return stream

  const nameQuality = name.replace(/^.*?fenix\s*flix\s*/i, '').trim()
  const hintQuality = String(
    (stream.behaviorHints && stream.behaviorHints.filename) || ''
  ).trim()
  // "HD"/"SD" são vagos; nesses casos o arquivo informado pelo FenixFlix
  // (ex.: "720p") é mais preciso.
  const quality =
    (!nameQuality || /^(hd|sd)$/i.test(nameQuality)) && hintQuality
      ? hintQuality
      : nameQuality
  const cleanTitle = title.replace(/fenix\s*flix/gi, 'OmakisAddon').trim()
  const hasQuality = /\b(4k|2160p?|1080p?|720p?|480p?|360p?|sd|hd)\b/i.test(cleanTitle)

  return {
    ...stream,
    name: 'OmakisAddon',
    title:
      quality && !hasQuality
        ? `📺 ${quality}\n${cleanTitle}`.trim()
        : cleanTitle
  }
}

// "Black Clover 2 Episódio 10 • Player 2 (MP4 720p)"
const SITE_STREAM_TITLE =
  /^(.*?)\s*•\s*Player\s*\d\s*\((HLS|MP4)(?:\s+([^)]*))?\)\s*$/i

/**
 * Dá às fontes do Animes Digital o mesmo formato das fontes do FenixFlix:
 * qualidade na primeira linha, título na segunda e o tipo (HLS/MP4) na terceira.
 */
function formatSiteStream(stream) {
  if (!stream) return stream

  const title = String(stream.title || '')
  const fromPlayer = title.match(SITE_STREAM_TITLE)

  if (fromPlayer) {
    const [, media, protocol, qualityRaw] = fromPlayer
    const quality = String(qualityRaw || '').trim()
    const lines = []
    if (quality) lines.push(`📺 ${quality}`)
    lines.push(`🐦‍🔥 ${media.trim()}`)
    lines.push(String(protocol).toUpperCase() === 'HLS' ? '📡 HLS' : '🎞️ MP4')
    return { ...stream, title: lines.join('\n') }
  }

  // Fallback: "Título • Abrir player externo" / "• Abrir episódio no site"
  const fallback = title.match(/^(.*?)\s*•\s*(Abrir .+)$/i)
  if (fallback && stream.externalUrl) {
    return { ...stream, title: `🐦‍🔥 ${fallback[1].trim()}\n🔗 ${fallback[2].trim()}` }
  }

  return stream
}

function normalizeStreamDisplay(stream) {
  return formatSiteStream(normalizeStreamBrand(stream))
}

/** Junta as fontes do site com as do FenixFlix, sem duplicar e da melhor para a pior. */
function mergeStreams(groups) {
  const seen = new Set()
  const merged = []

  for (const raw of [].concat(...groups)) {
    const stream = normalizeStreamDisplay(raw)
    if (!stream) continue

    const key =
      stream.url ||
      stream.externalUrl ||
      (stream.infoHash ? `${stream.infoHash}:${stream.fileIdx || 0}` : '')

    if (key) {
      if (seen.has(key)) continue
      seen.add(key)
    }

    merged.push(stream)
  }

  return merged
    .map((stream, index) => ({ stream, index, quality: streamQuality(stream) }))
    .sort((a, b) => b.quality - a.quality || a.index - b.index)
    .slice(0, 40)
    .map(({ stream }) => stream)
}

builder.defineStreamHandler(async ({ type, id }) => {
  const startedAt = Date.now()
  const groups = []
  let resolved = null

  if (!isSeriesType(type) && type !== 'movie') return { streams: [] }

  try {
    const target = parseStreamId(id)

    if (target) {
      groups.push(
        target.kind === 'episode'
          ? await scraper.getStreams(target.videoId)
          : await streamsForAnimeId(target)
      )
    } else {
      // Título aberto em outro catálogo (TMDB/IMDb/Kitsu/AniList...): descobre
      // qual anime do site corresponde e soma as fontes extras do FenixFlix.
      // As duas consultas são independentes, então rodam em paralelo — assim o
      // addon não espera a resolução do site quando só há fonte no FenixFlix.
      const siteStreams = EXTERNAL_ID_PREFIXES.test(id)
        ? resolver
            .resolveExternal(type, id)
            .catch((error) => {
              console.warn(`[animesdigital] não foi possível resolver "${id}":`, error.message)
              return null
            })
            .then(async (result) => {
              resolved = result
              if (!result) {
                console.log(`[animesdigital] "${id}" (${type}) não corresponde a nenhum título do site`)
                return []
              }
              return scraper.getStreams(result.videoId)
            })
            .catch((error) => {
              console.warn(`[animesdigital] erro nas fontes do site "${id}":`, error.message)
              return []
            })
        : Promise.resolve([])

      const [siteResult, fenixResult] = await Promise.allSettled([
        siteStreams,
        fenixflix.getStreams(type, id)
      ])

      if (siteResult.status === 'fulfilled') groups.push(siteResult.value)
      if (fenixResult.status === 'fulfilled') groups.push(fenixResult.value)
    }
  } catch (error) {
    console.error(`[animesdigital] erro nos streams "${id}":`, error.message)
  }

  const streams = mergeStreams(groups)
  logStreams(id, streams, startedAt, resolved)
  return { streams }
})

function logStreams(id, streams, startedAt, resolved) {
  const extra = resolved
    ? ` -> ${resolved.slug} (ep ${resolved.siteEpisode}, nota ${resolved.score})`
    : ''
  console.log(
    `[animesdigital] streams "${id}"${extra}: ${streams.length} em ${Date.now() - startedAt}ms`
  )
}

module.exports = builder.getInterface()
module.exports.manifest = manifest
