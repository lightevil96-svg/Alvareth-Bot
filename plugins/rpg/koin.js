import axios from 'axios';
import { createStickerFromBuffer } from '../sticker/sticker-engine.js';

let handler = async (m, { conn, args }) => {
  var arr = ["atas", "bawah"];
  if (!arr.includes(args[0])) throw "Pilih *atas* atau *bawah*!";
  var terbang = arr[Math.floor(Math.random() * arr.length)];
  var res;
  var pesan;
  var stiker;
  var MiliSecond = 3000; // 3 seconds

  let coins = parseInt(Math.floor(Math.random() * 100000));
  let exp = parseInt(Math.floor(Math.random() * 10000));
  let player = global.db.data.users[m.sender];
  if (!player) throw "Data pengguna tidak ditemukan. Pastikan Anda terdaftar!";

  // Default metadata untuk stiker
  const packname = "Koin Game";
  const author = "Bot RPG";

  if (terbang === "atas") {
    res = "https://cdn-icons-png.flaticon.com/512/1490/1490832.png";
    stiker = await createSticker(false, res, packname, author, 30);
    await conn.sendMessage(m.chat, { sticker: stiker });

    pesan = `*[ Menang ]*\n\nKamu Mendapatkan:\n+ Rp ${new Intl.NumberFormat('id-ID').format(coins)} Money\n+ ${new Intl.NumberFormat('id-ID').format(exp)} XP`;

    setTimeout(() => {
      conn.reply(m.chat, pesan, m);
    }, MiliSecond);

    player.money = (player.money || 0) + coins;
    player.exp = (player.exp || 0) + exp;
    player.tiketcoin = (player.tiketcoin || 0) + 1;
  } else if (terbang === "bawah") {
    res = "https://cdn-icons-png.flaticon.com/512/4315/4315581.png";
    stiker = await createSticker(false, res, packname, author, 30);
    await conn.sendMessage(m.chat, { sticker: stiker });

    pesan = `*[ Kalah ]*\n\nKamu Kehilangan:\n- Rp ${new Intl.NumberFormat('id-ID').format(coins)} Money\n- ${new Intl.NumberFormat('id-ID').format(exp)} XP`;

    setTimeout(() => {
      conn.reply(m.chat, pesan, m);
    }, MiliSecond);

    player.money = (player.money || 0) - coins;
    player.exp = (player.exp || 0) - exp;
    player.tiketcoin = (player.tiketcoin || 0) - 1;
  }
};

handler.help = ["putarkoin"];
handler.tags = ["rpg"];
handler.command = /^(putarkoin)$/i;

export default handler;

async function createSticker(img, url, packName, authorName, quality) {
  // Engine lokal hanya menerima buffer; ikon URL diunduh dulu dengan
  // timeout dan batas ukuran (paket formatter stiker lama mengunduh sendiri
  // sekaligus membawa sharp bersarang yang diduga memicu SIGABRT).
  let buffer = img ? Buffer.from(img) : null;
  let mimeHint = 'image/png';
  if (!buffer) {
    const res = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 20000,
      maxContentLength: 10 * 1024 * 1024,
      maxBodyLength: 10 * 1024 * 1024
    });
    buffer = Buffer.from(res.data);
    mimeHint = res.headers?.['content-type'] || mimeHint;
  }
  if (!buffer.length) throw new Error('Gambar koin kosong.');
  return createStickerFromBuffer(buffer, {
    fit: 'contain',
    mimeHint,
    packname: packName,
    author: authorName,
    quality
  });
}