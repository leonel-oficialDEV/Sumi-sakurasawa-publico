import ffmpeg from 'fluent-ffmpeg'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import authorized from '#handler'

const CHANNEL_JID = '120363324350463849@newsletter'

const TMP_DIR = './tmp'
const MAX_BYTES = 64 * 1024 * 1024
const SEND_TIMEOUT = 45000
const ROLE_TIMEOUT = 10000
const ADMIN_ROLES = new Set(['OWNER', 'ADMIN'])
const AUTHORIZED = new Set(authorized.map(n => String(n).replace(/\D/g, '')))

try {
  const ffmpegInstaller = await import('@ffmpeg-installer/ffmpeg')
  const installedPath = ffmpegInstaller?.default?.path || ffmpegInstaller?.path
  if (installedPath) ffmpeg.setFfmpegPath(installedPath)
} catch {
  ffmpeg.setFfmpegPath('ffmpeg')
}

const uid = () => crypto.randomBytes(6).toString('hex')

function withTimeout(promise, ms) {
  let t
  return Promise.race([
    promise,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms) })
  ]).finally(() => clearTimeout(t))
}

const numOf = s => s?.user?.id?.split(':')[0]?.split('@')[0] || '?'

async function getSenderNumber(sock, msg) {
  let jid = msg.sender || ''
  if (jid.endsWith('@lid')) {
    try {
      const alt = msg.key?.participantAlt || msg.key?.remoteJidAlt
      if (typeof alt === 'string' && alt.endsWith('@s.whatsapp.net')) {
        jid = alt
      } else {
        const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(jid)
        if (typeof pn === 'string' && pn.includes('@s.whatsapp.net')) jid = pn
      }
    } catch {}
  }
  return jid.replace(/\D/g, '')
}

function getSockets(current) {
  const list = [current, ...(global.conns || []).map(c => c?.sock || c)]
  const seen = new Set()
  return list.filter(s => {
    const id = numOf(s)
    if (!s?.sendMessage || id === '?' || seen.has(id)) return false
    seen.add(id)
    return true
  })
}

async function getRole(s) {
  try {
    const meta = await withTimeout(s.newsletterMetadata('jid', CHANNEL_JID), ROLE_TIMEOUT)
    return String(meta?.viewer_metadata?.role || '').toUpperCase() || null
  } catch {
    return null
  }
}

function getKind(m) {
  if (!m) return null
  const mime = (m.msg || m)?.mimetype || m.mimetype || ''
  const t = m.mtype || ''
  if (/image/.test(mime) || t === 'imageMessage' || m.imageMessage) return 'image'
  if (/video/.test(mime) || t === 'videoMessage' || m.videoMessage) return 'video'
  return null
}

async function toPNG(buffer) {
  try {
    const sharp = (await import('sharp')).default
    return await sharp(buffer).png().toBuffer()
  } catch {
    return buffer
  }
}

async function toMP4(buffer) {
  await fs.promises.mkdir(TMP_DIR, { recursive: true })
  const id = uid()
  const tmpIn = path.join(TMP_DIR, `${id}_in.media`)
  const tmpOut = path.join(TMP_DIR, `${id}_out.mp4`)
  try {
    await fs.promises.writeFile(tmpIn, buffer)
    await new Promise((resolve, reject) => {
      ffmpeg(tmpIn)
        .videoCodec('libx264')
        .audioCodec('aac')
        .videoFilters('scale=trunc(min(1280\\,iw)/2)*2:-2')
        .outputOptions([
          '-map 0:v:0', '-map 0:a:0?',
          '-pix_fmt yuv420p', '-profile:v baseline', '-level 3.1',
          '-preset veryfast', '-crf 28', '-maxrate 2M', '-bufsize 4M',
          '-b:a 96k', '-ac 2', '-ar 44100',
          '-movflags +faststart', '-map_metadata -1',
          '-max_muxing_queue_size 1024'
        ])
        .format('mp4')
        .on('end', resolve)
        .on('error', reject)
        .save(tmpOut)
    })
    return await fs.promises.readFile(tmpOut)
  } finally {
    await fs.promises.unlink(tmpIn).catch(() => {})
    await fs.promises.unlink(tmpOut).catch(() => {})
  }
}

export default {
  command: ['4c'],
  isOwner: true,
  description: 'Envía texto, imagen (png) o video (mp4) al canal.',
  category: 'downloader',
  run: async ({ sock, msg, args, usedPrefix, command }) => {
    const options = msg.chat.endsWith('@newsletter') ? undefined : { quoted: msg }
    const reply = text => sock.sendMessage(msg.chat, { text }, options)

    try {
      const q = msg.quoted ? msg.quoted : msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
      const src = getKind(msg) ? msg : getKind(q) ? q : null
      const kind = getKind(src)
      const argText = (args || []).join(' ').trim()
      const qText = q?.text || q?.body || q?.conversation || q?.extendedTextMessage?.text || ''

      let payloadBuilder
      if (kind) {
        await sock.sendMessage(msg.chat, { react: { text: '📢', key: msg.key } })
        const raw = typeof src.download === 'function' ? await src.download() : await sock.downloadMediaMessage(src)
        if (!raw?.length) return reply('《✧》 No se pudo descargar el archivo.')
        if (raw.length > MAX_BYTES) return reply('《✧》 El archivo pesa demasiado (máx. 64 MB).')

        if (kind === 'image') {
          const png = await toPNG(raw)
          payloadBuilder = () => ({ image: png, mimetype: 'image/png', ...(argText && { caption: argText }) })
        } else {
          const mp4 = await toMP4(raw)
          payloadBuilder = () => ({ video: mp4, mimetype: 'video/mp4', ...(argText && { caption: argText }) })
        }
      } else {
        const text = argText || qText
        if (!text) return reply(`《✧》 Uso: *${usedPrefix + command} <texto>* o responde a una imagen/video/texto.`)
        await sock.sendMessage(msg.chat, { react: { text: '📢', key: msg.key } })
        payloadBuilder = () => ({ text })
      }

      const senderNumber = await getSenderNumber(sock, msg)
      const sockets = AUTHORIZED.has(senderNumber) ? getSockets(sock) : [sock]
      const roles = await Promise.all(sockets.map(getRole))
      const admins = sockets.filter((_, i) => ADMIN_ROLES.has(roles[i]))
      const unknown = sockets.filter((_, i) => !roles[i])
      const candidates = [...admins, ...unknown]

      if (!candidates.length) {
        return reply(`> El socket no es admin del canal.`)
      }

      const failed = []
      let sentBy = null
      for (const s of candidates) {
        try {
          await withTimeout(s.sendMessage(CHANNEL_JID, payloadBuilder()), SEND_TIMEOUT)
          sentBy = s
          break
        } catch (e) {
          failed.push(`+${numOf(s)}: ${e.message}`)
        }
      }

      if (!sentBy) {
        return reply(`> No se pudo enviar al canal.\n${failed.slice(0, 5).join('\n')}`)
      }

      const verified = ADMIN_ROLES.has(roles[sockets.indexOf(sentBy)])
      await reply(verified
        ? `☘︎Enviado al canal☂︎`
        : `☘︎Enviado al canal☂︎`)
      await sock.sendMessage(msg.chat, { react: { text: '', key: msg.key } })
    } catch (e) {
      await reply(`> Error en *${usedPrefix + command}*: ${e.message}`)
    }
  }
}
