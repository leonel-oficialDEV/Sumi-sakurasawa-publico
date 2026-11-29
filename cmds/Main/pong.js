import fs from "fs";
import path from "path";

const SKIP_DIRS = new Set(['node_modules', '.git', '.cache']);
const SIZE_TTL = 5 * 60 * 1000;

const fmt = (ms) => (ms === null ? 'Error' : `${ms} ms`);

const getFolderSize = (dirPath) => {
  let size = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isFile()) size += fs.lstatSync(full).size;
      else if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) size += getFolderSize(full);
    }
  } catch { return size; }
  return size;
};

let sizeCache = { value: 0, time: 0 };
const getCachedSize = () => {
  if (Date.now() - sizeCache.time > SIZE_TTL) {
    sizeCache = { value: getFolderSize(process.cwd()), time: Date.now() };
  }
  return sizeCache.value;
};

// ── Rango ──
const getRank = (jid) => {
  const num = jid.split('@')[0].replace(/\D/g, '');
  const match = (list) =>
    (list || []).some((n) => {
      const [id, server] = String(n).split('@');
      return id.replace(/\D/g, '') === num && (!server || jid.endsWith(`@${server}`));
    });

  if (match(global.owner)) return 'Owner';
  if (match(global.devs)) return 'Dev';
  if (match(global.staff)) return 'Staff';
  if (match(global.inv)) return 'Invitado';
  return 'Usuario';
};

// ── Red ──
const measureNet = async () => {
  try {
    const t = Date.now();
    await fetch('https://1.1.1.1', { method: 'HEAD', signal: AbortSignal.timeout(5000) });
    return Date.now() - t;
  } catch { return null; }
};

export default {
  command: ["pong", "p2"],
  description: 'Ver el estado del bot.',
  category: "info",
  run: async ({ sock, msg }) => {
    const senderNumber = msg.sender.split('@')[0].replace(/\D/g, '');
    const userTag = msg.pushName || senderNumber || "Usuario";
    const userRank = getRank(msg.sender);

    const start = Date.now();
    const { key } = await sock.sendMessage(
      msg.chat,
      { text: `⌗°亗˚₊\n\`Usuario:\` *${userTag}*\n────────────────\n❅ *Calculando ping…*\n────────────────` },
      { quoted: msg }
    );
    const latency = Date.now() - start;

    const redMs = await measureNet();
    const ram = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2);
    const usedRom = (getCachedSize() / 1024 / 1024).toFixed(2);

    let m = `⌗°亗°₊\n\`Usuario:\` *${userTag}*\n`;
    m += `亗 \`Rango:\` *${userRank}*\n`;
    m += `────────────────\n`;
    m += `✎ \`RESPUESTA:\` ${fmt(latency)}\n`;
    m += `✎ \`RED:\` ${fmt(redMs)}\n`;
    m += `────────────────\n`;
    m += `ꕥ \`RAM usada:\` ${ram} MB\n`;
    m += `ꕥ \`Almac. usado:\` ${usedRom} MB\n`;
    m += `──────────────𝗌𝗎𝗆ⲓ`;

    await sock.sendMessage(msg.chat, { text: m, edit: key });
  },
};