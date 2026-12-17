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
      let channelMeta;
      try {
        channelMeta = await sock.newsletterMetadata('invite', inviteCode);
      } catch (e) {
        return msg.reply(`❌ No se pudo obtener la información del canal. Verifica que el enlace sea válido.\n*Detalle:* ${e.message}`);
      }

      const channelJid = channelMeta?.id;
      const channelName = channelMeta?.name || channelMeta?.thread_metadata?.name?.text || channelJid;

      if (!channelJid) {
        return msg.reply('❌ No se pudo resolver el JID del canal a partir del enlace.');
      }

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

      for (const botSock of allBots) {
        if (requested && queue.length >= requested) break;
        const botNum = cleanNumber(botSock.user?.id);
        try {
          const meta = await botSock.newsletterMetadata('jid', channelJid);
          const role = meta?.viewer_metadata?.role;

          if (role && role !== 'GUEST') {
            alreadyFollowing++;
            continue;
          }
          queue.push({ sock: botSock, num: botNum });
        } catch {
          queue.push({ sock: botSock, num: botNum });
        }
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

        try {
          await task.sock.newsletterFollow(channelJid);
          followedCount++;
          console.log(`[BF #${slotId}] (${i + 1}/${tasks.length}) Bot ${task.num} siguió a ${channelJid} tras ${task.delay}ms`);
        } catch (err) {
          failedCount++;
          console.error(`[BF #${slotId}] Error con bot ${task.num} en ${channelJid}: ${err.message}`);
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