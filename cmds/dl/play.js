import axios from 'axios'
import yts from 'yt-search'
import { getBuffer } from '#serialize'

const YT = 'https://www.youtube.com'
const CNV = 'https://cnv.cx/v2'
const FRAME = 'https://frame.y2meta-uk.com'
const UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'
const FALLBACK = { key: 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8', version: '2.20261002.10.00' }

const MP4_QUALITIES = [1080, 720, 480, 360, 240, 144]
const MP3_QUALITIES = [320, 256, 128]
const DEFAULT_MP4 = 360
const DEFAULT_MP3 = 128
const MAX_SECONDS = 10 * 60
const TIMEOUT_MS = 10 * 60 * 1000

const yt = axios.create({ timeout: 15000, headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Origin: YT, Referer: YT + '/' } })
const cnv = axios.create({ timeout: 15000, headers: { 'User-Agent': UA, Referer: FRAME + '/', Origin: FRAME } })

const withTimeout = (promise, ms, name) => Promise.race([
  promise,
  new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout ${name} ${ms}ms`)), ms))
])

const txt = (o) => (o ? o.simpleText || (o.runs ? o.runs.map((r) => r.text).join('') : null) : null) || null
function collect(node, out) {
  if (Array.isArray(node)) { for (const n of node) collect(n, out); return }
  if (!node || typeof node !== 'object') return
  if (node.videoRenderer) out.push(node.videoRenderer)
  for (const k in node) { if (k !== 'videoRenderer') collect(node[k], out) }
}
const toSeconds = (d) => (d ? d.split(':').reverse().reduce((a, v, i) => a + Number(v) * 60 ** i, 0) : 0)

async function getConfig() {
  try {
    const res = await withTimeout(axios.get(YT + '/?hl=en', { timeout: 10000, headers: { 'User-Agent': UA, Cookie: 'CONSENT=YES+1; SOCS=CAI' } }), 8000, 'getConfig')
    const html = String(res.data)
    const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)
    const version = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)
    return { key: key ? key[1] : FALLBACK.key, version: version ? version[1] : FALLBACK.version }
  } catch { return FALLBACK }
}

async function searchFirst(query) {
  try {
    const r = await yts(query)
    const v = r.videos?.[0]
    if (v) {
      return {
        videoId: v.videoId,
        title: v.title || 'Sin título',
        channel: v.author?.name || 'Desconocido',
        duration: v.timestamp,
        seconds: v.seconds,
        timestamp: v.timestamp,
        views: v.views,
        thumbnail: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
        url: `https://www.youtube.com/watch?v=${v.videoId}`,
        author: v.author
      }
    }
  } catch {}
  try {
    const cfg = await getConfig()
    const res = await yt.post(`${YT}/youtubei/v1/search?key=${cfg.key}&prettyPrint=false`, { context: { client: { clientName: 'WEB', clientVersion: cfg.version, hl: 'es', gl: 'CO' } }, query, params: 'EgIQAQ==' }, { headers: { 'X-Youtube-Client-Name': '1', 'X-Youtube-Client-Version': cfg.version } })
    const found = []
    collect(res.data, found)
    const v = found.find((x) => x.videoId)
    if (!v) return null
    return { videoId: v.videoId, title: txt(v.title) || 'Sin título', channel: txt(v.ownerText) || 'Desconocido', duration: txt(v.lengthText), thumbnail: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`, url: `https://www.youtube.com/watch?v=${v.videoId}` }
  } catch { return null }
}

function extractVideoId(input) {
  const s = String(input).trim()
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s
  const m = s.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|music\.youtube\.com\/.*v=))([A-Za-z0-9_-]{11})/)
  return m ? m[1] : null
}

async function getInfoById(videoId) {
  try {
    const r = await yts(`https://www.youtube.com/watch?v=${videoId}`)
    if (r.videos?.[0]) return r.videos[0]
  } catch {}
  try {
    const res = await axios.get(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`, { timeout: 10000 })
    return { videoId, title: res.data.title || 'Sin título', channel: res.data.author_name || 'Desconocido', duration: null, thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, url: `https://www.youtube.com/watch?v=${videoId}` }
  } catch { return { videoId, title: 'Sin título', channel: 'Desconocido', duration: null, thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, url: `https://www.youtube.com/watch?v=${videoId}` } }
}

async function getKey(videoId) {
  const res = await withTimeout(cnv.get(`${CNV}/sanity/key?id=${videoId}`), 10000, 'getKey')
  return res.data.key
}

async function convert(key, videoId, format, videoQuality, audioBitrate) {
  const res = await withTimeout(cnv.post(`${CNV}/converter`, new URLSearchParams({ link: `https://youtu.be/${videoId}`, format, audioBitrate: String(audioBitrate), videoQuality: String(videoQuality), filenameStyle: 'pretty', vCodec: 'h264' }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded', accept: '*/*', key } }), 15000, 'convert')
  return (res.data && res.data.url) || null
}

async function convertWithFallback(videoId, isAudio, wanted) {
  try {
    const key = await getKey(videoId)
    const list = isAudio ? MP3_QUALITIES : MP4_QUALITIES
    const start = list.indexOf(wanted)
    const order = list.slice(start === -1 ? 0 : start)
    for (const q of order) {
      try {
        const url = isAudio ? await convert(key, videoId, 'mp3', 720, q) : await convert(key, videoId, 'mp4', q, 128)
        if (url) return { url, quality: isAudio ? `${q}kbps` : `${q}p`, source: 'cnv' }
      } catch {}
    }
  } catch {}
  return null
}

async function getYTMP3_fallback(ytUrl) {
  try {
    const apiUrl = global.APIs?.evogb?.url || global.evogb?.url
    const apiKey = global.APIs?.evogb?.key || global.evogb?.key
    if (!apiUrl || !apiKey) return null
    const url = `${apiUrl}/dl/ytmp3?url=${encodeURIComponent(ytUrl)}&key=${apiKey}`
    const res = await withTimeout(axios.get(url).then(r => r.data), 15000, 'ytmp3')
    if (res?.status && res.data?.dl) return { url: res.data.dl, quality: res.data.quality || '128kbps', source: 'evo' }
  } catch {}
  return null
}

async function getYTMP4_fallback(ytUrl, quality = '360p') {
  try {
    const apiUrl = global.APIs?.evogb?.url || global.evogb?.url
    const apiKey = global.APIs?.evogb?.key || global.evogb?.key
    if (!apiUrl || !apiKey) return null
    const url = `${apiUrl}/dl/ytmp4?url=${encodeURIComponent(ytUrl)}&quality=${quality}&key=${apiKey}`
    const res = await withTimeout(axios.get(url).then(r => r.data), 15000, 'ytmp4')
    if (res?.status && res.data?.dl) return { url: res.data.dl, quality: res.data.quality || quality, source: 'evo' }
  } catch {}
  return null
}

async function getDownloadUrl(videoId, ytUrl, isAudio, wanted) {
  let result = await convertWithFallback(videoId, isAudio, wanted)
  if (result) return result
  if (isAudio) result = await getYTMP3_fallback(ytUrl)
  else result = await getYTMP4_fallback(ytUrl, `${wanted}p`)
  return result
}

function limpiarTexto(t = '') { return String(t).replace(/[\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) }
function formatearDuracion(s = 0) { s = Number(s) || 0; const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = Math.floor(s % 60); return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}` }
function parseQualityArg(arg) {
  if (!arg) return null
  const cleaned = String(arg).toLowerCase().replace('p', '').replace('kbps', '')
  const num = parseInt(cleaned, 10)
  if (MP4_QUALITIES.includes(num)) return num
  return null
}

export default {
  command: ['play', 'mp3', 'ytaudio', 'yta', 'playaudio'],
  category: 'downloader',
  run: async ({ sock, msg, text, args, usedPrefix, command }) => {
    const chatId = msg.chat
    const options = chatId.endsWith('@newsletter') ? undefined : { quoted: msg }
    let q = text?.trim() || args.join(' ').trim()
    if (!q) return sock.sendMessage(chatId, { text: `Usa: *${usedPrefix}${command}* <nombre o link> [calidad]` }, options)

    const cmd = command.toLowerCase()
    const isDirectAudio = ['mp3', 'ytaudio', 'yta', 'playaudio'].includes(cmd)
    const isDirectVideo = ['mp4', 'ytvideo', 'ytv', 'playvid'].includes(cmd)

    let wantedMP4 = DEFAULT_MP4
    let wantedMP3 = DEFAULT_MP3

    let splitArgs = q.split(/\s+/)
    let lastArg = splitArgs[splitArgs.length - 1]
    let qualityFromArg = parseQualityArg(lastArg)
    if (qualityFromArg) {
      wantedMP4 = qualityFromArg
      splitArgs.pop()
      q = splitArgs.join(' ')
    }

    await sock.sendMessage(chatId, { react: { text: '🕒', key: msg.key } })

    try {
      let info
      const vid = extractVideoId(q)
      if (vid) {
        const r = await yts(`https://www.youtube.com/watch?v=${vid}`)
        info = r.videos?.[0] || await getInfoById(vid)
      } else {
        info = await searchFirst(q)
      }
      if (!info) return sock.sendMessage(chatId, { text: 'No hay resultados' }, options)

      const secs = Number(info.seconds) || toSeconds(info.duration) || toSeconds(info.timestamp)
      if (secs && secs > MAX_SECONDS) return sock.sendMessage(chatId, { text: `Video muy largo` }, options)

      const title = info.title || 'Sin título'
      const channel = info.author?.name || info.channel || 'Desconocido'
      const duration = info.timestamp || info.duration || formatearDuracion(secs)
      const views = info.views ? Number(info.views).toLocaleString() : 'Desconocido'
      const videoId = info.videoId || extractVideoId(info.url)
      const ytUrl = `https://www.youtube.com/watch?v=${videoId}`

      if (isDirectAudio) {
        let infoMsg = `➩ *${title}*\n\n> ❖ Canal › *${channel}*\n> ⴵ Duración › *${duration}*\n> ❀ Vistas › *${views}*\n> ❒ Link › ${info.url}\n\n> _Descargando audio..._`
        try {
          const buf = await getBuffer(info.thumbnail)
          await sock.sendMessage(chatId, { image: buf, caption: infoMsg }, options)
        } catch { await sock.sendMessage(chatId, { text: infoMsg }, options) }
        const result = await getDownloadUrl(videoId, ytUrl, true, wantedMP3)
        if (!result) return sock.sendMessage(chatId, { text: '❌ No se pudo descargar.' }, options)
        const safeName = limpiarTexto(title)
        try {
          await sock.sendMessage(chatId, { audio: { url: result.url }, mimetype: 'audio/mpeg', fileName: `${safeName}.mp3` }, options)
        } catch {
          const res = await cnv.get(result.url, { responseType: 'arraybuffer', timeout: 180000 })
          await sock.sendMessage(chatId, { audio: Buffer.from(res.data), mimetype: 'audio/mpeg', fileName: `${safeName}.mp3` }, options)
        }
        await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } })
        return
      }

      if (isDirectVideo) {
        let infoMsg = `➩ *${title}*\n\n> ❖ Canal › *${channel}*\n> ⴵ Duración › *${duration}*\n> ❀ Vistas › *${views}*\n> ❒ Link › ${info.url}\n\n> _Descargando video ${wantedMP4}p..._`
        try {
          const buf = await getBuffer(info.thumbnail)
          await sock.sendMessage(chatId, { image: buf, caption: infoMsg }, options)
        } catch { await sock.sendMessage(chatId, { text: infoMsg }, options) }
        const result = await getDownloadUrl(videoId, ytUrl, false, wantedMP4)
        if (!result) return sock.sendMessage(chatId, { text: '❌ No se pudo descargar.' }, options)
        const safeName = limpiarTexto(title)
        try {
          await sock.sendMessage(chatId, { video: { url: result.url }, mimetype: 'video/mp4', fileName: `${safeName}.mp4`, caption: `➩ ${title}\n✎ ${result.quality} [${result.source}]` }, options)
        } catch {
          const res = await cnv.get(result.url, { responseType: 'arraybuffer', timeout: 180000 })
          await sock.sendMessage(chatId, { video: Buffer.from(res.data), mimetype: 'video/mp4', fileName: `${safeName}.mp4`, caption: `➩ ${title}` }, options)
        }
        await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } })
        return
      }

      let infoMessage = `➩ *${title}*\n\n`
      infoMessage += `> ❖ Canal › *${channel}*\n`
      infoMessage += `> ⴵ Duración › *${duration}*\n`
      infoMessage += `> ❀ Vistas › *${views}*\n`
      infoMessage += `> ❒ Link › ${info.url}\n\n`
      if (wantedMP4 !== DEFAULT_MP4) infoMessage += `> Calidad solicitada: *${wantedMP4}p*\n\n`
      infoMessage += `Responde con *mp3* / *ytaudio* o *mp4* / *ytvideo* o toca el botón`

      const buttons = [
        { buttonId: `ytaudio|${videoId}|${wantedMP3}`, buttonText: { displayText: '🎧 MP3' }, type: 1 },
        { buttonId: `ytvideo|${videoId}|${wantedMP4}`, buttonText: { displayText: `🎥 MP4 ${wantedMP4}p` }, type: 1 }
      ]

      let sent
      try {
        const buf = await getBuffer(info.thumbnail)
        sent = await sock.sendMessage(chatId, { image: buf, caption: infoMessage, buttons, footer: 'Elige una opción' }, options)
      } catch { sent = await sock.sendMessage(chatId, { text: infoMessage, buttons, footer: 'Elige una opción' }, options) }

      const sentId = sent.key.id
      let uses = 0
      const usedTypes = new Set()
      const processedIds = new Set()

      const collector = async (upsert) => {
        const m = upsert.messages?.[0]
        if (!m || m.key.remoteJid !== chatId) return
        if (processedIds.has(m.key.id)) return
        const btnId = m.message?.buttonsResponseMessage?.selectedButtonId || m.message?.templateButtonReplyMessage?.selectedId || ''
        const raw = (m.message?.conversation || m.message?.extendedTextMessage?.text || '').toLowerCase().trim()
        let type, vId, wanted
        if (btnId) {
          const p = btnId.split('|')
          type = p[0]; vId = p[1]; wanted = parseInt(p[2], 10)
        } else {
          const ctx = m.message?.extendedTextMessage?.contextInfo
          if (ctx?.stanzaId !== sentId) return
          if (['mp3', 'audio', 'ytaudio', 'a', 'ytmp3', 'yta', 'play'].includes(raw)) { type = 'ytaudio'; vId = videoId; wanted = wantedMP3 }
          else if (['mp4', 'video', 'ytvideo', 'v', 'ytmp4', 'ytv', 'play2'].includes(raw)) { type = 'ytvideo'; vId = videoId; wanted = wantedMP4 }
          else return
        }
        if (usedTypes.has(type)) return
        if (uses >= 2) return
        processedIds.add(m.key.id)
        usedTypes.add(type)
        uses++
        if (uses >= 2) { clearTimeout(timer); sock.ev.off('messages.upsert', collector) }
        try {
          await sock.sendMessage(chatId, { react: { text: '🕒', key: m.key } })
          const isAudio = type === 'ytaudio'
          const url = `https://www.youtube.com/watch?v=${vId}`
          const finalWanted = isAudio ? (wanted || wantedMP3) : (wanted || wantedMP4)
          const result = await getDownloadUrl(vId, url, isAudio, finalWanted)
          if (!result) return sock.sendMessage(chatId, { text: '❌ No se pudo descargar (cnv + evo fallaron).' }, { quoted: m })
          const safeName = limpiarTexto(title)
          if (isAudio) {
            try { await sock.sendMessage(chatId, { audio: { url: result.url }, mimetype: 'audio/mpeg', fileName: `${safeName}.mp3` }, { quoted: m }) }
            catch {
              const res = await cnv.get(result.url, { responseType: 'arraybuffer', timeout: 180000 })
              await sock.sendMessage(chatId, { audio: Buffer.from(res.data), mimetype: 'audio/mpeg', fileName: `${safeName}.mp3` }, { quoted: m })
            }
          } else {
            try { await sock.sendMessage(chatId, { video: { url: result.url }, mimetype: 'video/mp4', fileName: `${safeName}.mp4`, caption: `➩ ${title}\n✎ ${result.quality} [${result.source}]` }, { quoted: m }) }
            catch {
              const res = await cnv.get(result.url, { responseType: 'arraybuffer', timeout: 180000 })
              await sock.sendMessage(chatId, { video: Buffer.from(res.data), mimetype: 'video/mp4', fileName: `${safeName}.mp4`, caption: `➩ ${title}` }, { quoted: m })
            }
          }
          await sock.sendMessage(chatId, { react: { text: '✅', key: m.key } })
        } catch (e) {
          await sock.sendMessage(chatId, { text: `Error: ${e.message}` }, { quoted: m })
        }
      }

      sock.ev.on('messages.upsert', collector)
      const timer = setTimeout(async () => {
        try { sock.ev.off('messages.upsert', collector) } catch {}
        if (uses === 0) {
          const timeMsg = `《✧》 *Tiempo de descarga agotado*\n\n> No seleccionaste ninguna opción a tiempo.\n> Vuelve a usar *${usedPrefix}${command}* y elige un servicio de descarga.\n\n> ⏰ *Límite: 10 minutos*`
          await sock.sendMessage(chatId, { text: timeMsg }, options)
        }
      }, TIMEOUT_MS)

      await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } })
    } catch (e) {
      await sock.sendMessage(chatId, { text: `Error: ${e.message}` }, { quoted: msg })
    }
  }
}