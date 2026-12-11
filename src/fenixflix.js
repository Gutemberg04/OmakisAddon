'use strict'

/**
 * Integração com o FenixFlix (https://fenixflix.fenixhub.online).
 *
 * O FenixFlix é outro addon: ele mantém os próprios catálogos (TMDB/ZeusAnime)
 * e as próprias fontes. Aqui só consultamos os endpoints públicos dele e
 * repassamos o resultado, para que os catálogos e as fontes extras apareçam
 * dentro do OmakisAddon.
 */

const config = require('./config')
const cache = require('./cache')

const SETTINGS = config.FENIXFLIX
const BASE = SETTINGS.baseUrl
const CONFIG_PATH = String(SETTINGS.config || '').replace(/\|/g, '%7C')

const TTL = {
  catalog: 10 * 60 * 1000,
  meta: 60 * 60 * 1000,
  stream: 15 * 60 * 1000
}

// Catálogos nossos -> catálogo equivalente no FenixFlix.
const CATALOGS = {
  'fenix-movies': {
    type: 'movie',
    remote: 'populares_fenix',
    name: 'FenixFlix • Filmes Populares'
  },
  'fenix-series': {
    type: 'series',
    remote: 'populares_fenix',
    name: 'FenixFlix • Séries Populares'
  },
  'fenix-special': {
    type: 'movie',
    remote: 'sazonal_fenix',
    name: 'FenixFlix • Datas Especiais'
  },
  'fenix-new': {
    type: 'series',
    remote: 'episodios_novos',
    name: 'FenixFlix • Novos Episódios'
  }
}

/** Itens de catálogo prontos para o manifest (quando a integração está ativa). */
function manifestCatalogs() {
  if (!SETTINGS.enabled) return []
  return Object.entries(CATALOGS).map(([id, catalog]) => ({
    type: catalog.type,
    id,
    name: catalog.name,
    extra: [{ name: 'skip', isRequired: false }]
  }))
}

/** Descobre o catálogo remoto a partir do id que declaramos no manifest. */
function catalogById(type, id) {
  if (!SETTINGS.enabled) return null
  const catalog = CATALOGS[id]
  if (!catalog) return null
  if (normalizeType(type) !== catalog.type) return null
  return catalog
}

function normalizeType(type) {
  return type === 'tv' ? 'series' : type
}

function remoteUrl(path) {
  return `${BASE}/${CONFIG_PATH}/${path}`
}

async function fetchJson(path) {
  const response = await fetch(remoteUrl(path), {
    headers: {
      'user-agent': config.USER_AGENT,
      accept: 'application/json'
    },
    signal: AbortSignal.timeout(SETTINGS.timeoutMs)
  })

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} em ${path}`)
  }

  return response.json()
}

async function getCatalog(type, catalog, skip = 0) {
  const remoteType = normalizeType(type)

  const items = await cache.wrap(
    `fenix:catalog:${remoteType}:${catalog.remote}`,
    TTL.catalog,
    async () => {
      const data = await fetchJson(
        `catalog/${remoteType}/${encodeURIComponent(catalog.remote)}.json`
      )
      const metas = Array.isArray(data && data.metas) ? data.metas : []

      // Alguns catálogos vêm com itens repetidos.
      const seen = new Set()
      return metas.filter((meta) => {
        if (!meta || typeof meta.id !== 'string' || seen.has(meta.id)) return false
        seen.add(meta.id)
        return true
      })
    }
  )

  return skip > 0 ? items.slice(skip) : items
}

async function getMeta(type, id) {
  if (!SETTINGS.enabled) return null
  if (!/^[a-z0-9]+:/i.test(id) && !id.startsWith('tt')) return null

  const remoteType = normalizeType(type)

  try {
    const data = await cache.wrap(
      `fenix:meta:${remoteType}:${id}`,
      TTL.meta,
      () => fetchJson(`meta/${remoteType}/${encodeURIComponent(id)}.json`)
    )
    return (data && data.meta) || null
  } catch (error) {
    console.warn(`[fenixflix] meta "${id}": ${error.message}`)
    return null
  }
}

async function getStreams(type, id) {
  if (!SETTINGS.enabled) return []

  const remoteType = normalizeType(type)

  try {
    const streams = await cache.wrap(
      `fenix:stream:${remoteType}:${id}`,
      TTL.stream,
      async () => {
        const data = await fetchJson(
          `stream/${remoteType}/${encodeURIComponent(id)}.json`
        )
        return Array.isArray(data && data.streams) ? data.streams : []
      }
    )
    return streams
  } catch (error) {
    console.warn(`[fenixflix] streams "${id}": ${error.message}`)
    return []
  }
}

module.exports = {
  enabled: SETTINGS.enabled,
  manifestCatalogs,
  catalogById,
  getCatalog,
  getMeta,
  getStreams
}
