import fs from 'fs';
import path from 'path';
import { getBinaryNodeChild, S_WHATSAPP_NET, QueryIds } from 'baileys';

const cleanNumber = (jid) => String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomDelay = (min = 500, max = 50000) => Math.floor(Math.random() * (max - min + 1)) + min;

const MAX_QUEUES = 2;

const permitidos = new Set([
  '593989068253',
  '5491157745642',
  '584148014097',
  '593968596548',
  '5491128178894',
  '573015200599', 
]);

// Registro de colas activas: slotId -> { id, channelName, channelJid, startedAt, tasks, currentIndex, currentTaskEndsAt }
const activeQueues = new Map();

function getAvailableSlotId() {
  for (let i = 1; i <= MAX_QUEUES; i++) {
    if (!activeQueues.has(i)) return i;
  }
  return null;
}

function formatRemainingTime(ms) {
  const safeMs = Math.max(0, Number(ms) || 0);
  const totalSec = Math.ceil(safeMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function getQueueRemainingMs(queueState) {
  const now = Date.now();
  let remaining = 0;

  if (queueState.currentIndex < queueState.tasks.length) {
    if (queueState.currentTaskEndsAt && queueState.currentTaskEndsAt > now) {
      remaining += queueState.currentTaskEndsAt - now;
    }

    for (let i = queueState.currentIndex + 1; i < queueState.tasks.length; i++) {
      remaining += queueState.tasks[i].delay;
    }
  }

  return remaining;
}

function buildQueuesStatusText(header) {
  let statusText = `${header}\n\n`;

  for (let slot = 1; slot <= MAX_QUEUES; slot++) {
    const q = activeQueues.get(slot);
    if (q) {
      const remMs = getQueueRemainingMs(q);
      const pendingBots = Math.max(0, q.tasks.length - q.currentIndex);
      statusText +=
        `• *Cola #${slot}* (${q.channelName})\n` +
        `  ⏳ Tiempo restante: *${formatRemainingTime(remMs)}* (${pendingBots} bot(s) pendiente(s))\n`;
    } else {
      statusText += `• *Cola #${slot}:* 🟢 Libre\n`;
    }
  }

  return statusText.trim();
}

const FOLLOWS_PATH = path.join(process.cwd(), 'storage', 'bf-seguidos.json');
const MAX_STORED_CHANNELS = 100;

function loadFollows() {
  try {
    const data = JSON.parse(fs.readFileSync(FOLLOWS_PATH, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function saveFollows(store) {
  try {
    fs.mkdirSync(path.dirname(FOLLOWS_PATH), { recursive: true });
    const keys = Object.keys(store);
    if (keys.length > MAX_STORED_CHANNELS) {
      for (const k of keys.slice(0, keys.length - MAX_STORED_CHANNELS)) delete store[k];
    }
    fs.writeFileSync(FOLLOWS_PATH, JSON.stringify(store));
  } catch (e) {
    console.error(`[BF] No se pudo guardar el registro de seguidores: ${e.message}`);
  }
}

function rememberFollow(channelJid, num) {
  const store = loadFollows();
  const set = new Set(store[channelJid] || []);
  set.add(num);
  delete store[channelJid];
  store[channelJid] = [...set];
  saveFollows(store);
}

async function mexRaw(sock, queryId, variables) {
  const result = await sock.query({
    tag: 'iq',
    attrs: { id: sock.generateMessageTag(), type: 'get', to: S_WHATSAPP_NET, xmlns: 'w:mex' },
    content: [
      {
        tag: 'query',
        attrs: { query_id: queryId },
        content: Buffer.from(JSON.stringify({ variables }), 'utf-8'),
      },
    ],
  });
  const content = getBinaryNodeChild(result, 'result')?.content;
  if (!content) return null;
  return Buffer.isBuffer(content) ? content : Buffer.from(content);
}

const metaVariables = (type, key) => ({
  fetch_creation_time: true,
  fetch_full_image: true,
  fetch_viewer_metadata: true,
  input: { key, type },
});

async function findChannelJidRaw(sock, inviteCode) {
  let buf = null;
  try {
    buf = await mexRaw(sock, QueryIds.METADATA, metaVariables('INVITE', inviteCode));
  } catch {
    return null;
  }
  if (!buf) return null;
  try {
    const id = JSON.parse(buf.toString('utf8'))?.data?.xwa2_newsletter_metadata?.id;
    if (typeof id === 'string' && id.endsWith('@newsletter')) return id;
  } catch {}
  const found = buf.toString('latin1').match(/120363\d{8,14}/);
  return found ? `${found[0]}@newsletter` : null;
}

async function getChannelInfo(sock, channelJid) {
  try {
    const meta = await sock.newsletterMetadata('jid', channelJid);
    return {
      name: meta?.thread_metadata?.name?.text || meta?.name || null,
      role: meta?.viewer_metadata?.role || null,
      verified: true,
    };
  } catch {}
  try {
    const buf = await mexRaw(sock, QueryIds.METADATA, metaVariables('JID', channelJid));
    if (buf) {
      const text = buf.toString('latin1');
      const strict = text.match(/(?:\x05(OWNER|ADMIN|GUEST)|\x0a(SUBSCRIBER))/);
      const loose = text.match(/(?<![A-Za-z])(OWNER|ADMIN|SUBSCRIBER|GUEST)/);
      const role = strict ? strict[1] || strict[2] : loose ? loose[1] : null;
      const nameMatch = text.match(/ACTIVE[^]{1,4}?1[789]\d{8}([^\x00-\x1f]+?)1[789]\d{8}/);
      const name = nameMatch ? Buffer.from(nameMatch[1], 'latin1').toString('utf8') : null;
      const hex = buf.toString('hex').slice(0, 2000);
      if (role) return { name, role, verified: true, hex };
      return { name, role: null, verified: false, hex };
    }
  } catch {}
  return { name: null, role: null, verified: false };
}

async function followChannelWithSocket(s, channelJid) {
  try {
    await s.newsletterFollow(channelJid);
    return { ok: true };
  } catch (err) {
    const info = await getChannelInfo(s, channelJid);
    if (info.verified) {
      if (info.role && info.role !== 'GUEST') return { ok: true };
      return { ok: false, error: err?.message || 'Error al seguir canal' };
    }
    if (err instanceof SyntaxError) return { ok: true };
    return { ok: false, error: err?.message || 'Error al seguir canal' };
  }
}

export default {
  command: ['bf'],
  category: 'owner',
  isOwner: true,

  run: async ({ sock, msg, text, usedPrefix, command }) => {
    if (!permitidos.has(cleanNumber(msg?.sender || msg?.key?.participant || msg?.key?.remoteJid))) {
      return msg.reply('《✧》 No tienes permiso para usar este comando.\n\n> Solo usuarios autorizados pueden usar bf');
    }

    const cleanText = String(text || '').trim();

    const countMatch = cleanText.match(/^(\d+)\s/);
    const requested = countMatch ? parseInt(countMatch[1], 10) : 0;
    if (countMatch && requested < 1) {
      return msg.reply(
        `ꕤ La cantidad de bots debe ser mayor que 0.\n` +
        `✎ *Ejemplo:* ${usedPrefix}${command} 10 https://whatsapp.com/channel/0029VaXXXXXXXXXXXX`
      );
    }

    // 1. Si se ejecuta solo #bf (sin argumentos) y hay al menos una cola activa, mostrar estado y cupos libres
    if (!cleanText && activeQueues.size > 0) {
      return msg.reply(
        buildQueuesStatusText(`《✧》 *ESTADO DE COLAS (${activeQueues.size}/${MAX_QUEUES})* 《✧》`)
      );
    }

    // 2. Si ambas colas están ocupadas, avisar con el tiempo restante de cada una
    if (activeQueues.size >= MAX_QUEUES) {
      return msg.reply(
        buildQueuesStatusText(`⚠️ Las *${MAX_QUEUES}* colas de *${usedPrefix}${command}* están llenas.`)
      );
    }

    // 3. Validar enlace de canal de WhatsApp
    const linkMatch = cleanText.match(/whatsapp\.com\/channel\/([0-9A-Za-z_-]+)/i);
    if (!linkMatch) {
      return msg.reply(
        `ꕤ Debes proporcionar el enlace válido de un canal de WhatsApp.\n` +
        `✎ *Ejemplo:* ${usedPrefix}${command} 10 https://whatsapp.com/channel/0029VaXXXXXXXXXXXX`
      );
    }

    const inviteCode = linkMatch[1];
    const slotId = getAvailableSlotId();

    try {
      await msg.react('⏳');

      // 4. Resolver JID y metadata del canal
      let channelJid = null;
      let channelName = null;
      let metaError = null;
      try {
        const channelMeta = await sock.newsletterMetadata('invite', inviteCode);
        channelJid = channelMeta?.id || null;
        channelName = channelMeta?.name || channelMeta?.thread_metadata?.name?.text || null;
      } catch (e) {
        metaError = e;
      }

      if (!channelJid) channelJid = await findChannelJidRaw(sock, inviteCode);

      if (!channelJid) {
        return msg.reply(
          `❌ No se pudo obtener la información del canal. Verifica que el enlace sea válido.` +
          (metaError ? `\n*Detalle:* ${metaError.message}` : '')
        );
      }

      if (!channelName) channelName = (await getChannelInfo(sock, channelJid)).name || channelJid;

      // 5. Armar lista única de sockets activos de la colmena
      const rawSockets = [global.sock, ...(Array.isArray(global.conns) ? global.conns : [])].filter(Boolean);
      const uniqueSockets = new Map();

      for (const s of rawSockets) {
        const num = cleanNumber(s?.user?.id);
        if (!num) continue;
        if (s.ws?.isOpen === false) continue;
        if (s.sessionId && global.SUBS_PAUSED?.has(s.sessionId)) continue;
        if (!uniqueSockets.has(num)) {
          uniqueSockets.set(num, s);
        }
      }

      const allBots = Array.from(uniqueSockets.values());
      if (allBots.length === 0) {
        return msg.reply('⚠️ No hay sockets activos disponibles en la colmena.');
      }

      // 6. Filtrar bots que ya siguen el canal y armar la cola
      const queue = [];
      let alreadyFollowing = 0;
      let unverified = 0;
      let hexLogged = false;
      let hexOkLogged = false;
      const known = new Set(loadFollows()[channelJid] || []);

      for (const botSock of allBots) {
        if (requested && queue.length >= requested) break;
        const botNum = cleanNumber(botSock.user?.id);
        const info = await getChannelInfo(botSock, channelJid);

        let follows;
        if (info.verified) {
          follows = Boolean(info.role && info.role !== 'GUEST');
          if (!hexOkLogged && info.hex) {
            hexOkLogged = true;
            console.log(`[BF] respuesta con rol ${info.role} (hex): ${info.hex}`);
          }
        } else {
          unverified++;
          follows = known.has(botNum);
          if (!hexLogged && info.hex) {
            hexLogged = true;
            console.log(`[BF] respuesta sin rol legible (hex): ${info.hex}`);
          }
        }

        if (follows) {
          alreadyFollowing++;
          continue;
        }
        queue.push({ sock: botSock, num: botNum });
      }

      if (queue.length === 0) {
        await msg.react('✅');
        return msg.reply(
          `《✧》 *COLMENA SINCRONIZADA* 《✧》\n\n` +
          `📢 *Canal:* ${channelName}\n` +
          `🆔 *JID:* \`${channelJid}\`\n` +
          `✅ Todos los bots activos (${alreadyFollowing}/${allBots.length}) ya seguían este canal.`
        );
      }

      // 7. Asignar delay aleatorio (500ms - 50000ms) a cada bot y registrar la cola en su slot (1 o 2)
      const tasks = queue.map((item) => ({
        ...item,
        delay: randomDelay(500, 50000),
      }));

      const queueState = {
        id: slotId,
        channelName,
        channelJid,
        startedAt: Date.now(),
        tasks,
        currentIndex: 0,
        currentTaskEndsAt: 0,
      };

      activeQueues.set(slotId, queueState);

      const totalEstimatedMs = tasks.reduce((acc, t) => acc + t.delay, 0);

      await msg.reply(
        `《✧》 *COLA #${slotId} INICIADA* 《✧》\n\n` +
        `📢 *Canal:* ${channelName}\n` +
        `🆔 *JID:* \`${channelJid}\`\n` +
        `🤖 *Bots activos:* ${allBots.length}\n` +
        (requested ? `🎯 *Solicitados:* ${requested}${tasks.length < requested ? ` (solo hay ${tasks.length} disponibles)` : ''}\n` : '') +
        `⏭️ *Descartados (ya seguían):* ${alreadyFollowing}\n` +
        (unverified ? `🔎 *Sin verificar (se usó el registro):* ${unverified}\n` : '') +
        `⏳ *En cola:* ${tasks.length}\n` +
        `⏱️ *Tiempo estimado total:* ~${formatRemainingTime(totalEstimatedMs)}`
      );

      // 8. Ejecutar secuencialmente dentro de esta cola (un bot a la vez)
      let followedCount = 0;
      let failedCount = 0;

      for (let i = 0; i < tasks.length; i++) {
        queueState.currentIndex = i;
        const task = tasks[i];

        queueState.currentTaskEndsAt = Date.now() + task.delay;
        await sleep(task.delay);
        queueState.currentTaskEndsAt = 0;

        if (task.sock.ws?.isOpen === false) {
          failedCount++;
          continue;
        }

        const res = await followChannelWithSocket(task.sock, channelJid);
        if (res.ok) {
          followedCount++;
          rememberFollow(channelJid, task.num);
          console.log(`[BF #${slotId}] (${i + 1}/${tasks.length}) Bot ${task.num} siguió a ${channelJid} tras ${task.delay}ms`);
        } else {
          failedCount++;
          console.error(`[BF #${slotId}] Error con bot ${task.num} en ${channelJid}: ${res.error}`);
        }
      }

      queueState.currentIndex = tasks.length;

      await msg.react('✅');
      return msg.reply(
        `《✧》 *COLA #${slotId} FINALIZADA* 《✧》\n\n` +
        `📢 *Canal:* ${channelName}\n` +
        `✅ *Nuevos seguidores:* ${followedCount}\n` +
        `⏭️ *Ya lo seguían:* ${alreadyFollowing}\n` +
        `❌ *Fallidos / Desconectados:* ${failedCount}`
      );
    } finally {
      if (slotId !== null) activeQueues.delete(slotId);
    }
  },
};
