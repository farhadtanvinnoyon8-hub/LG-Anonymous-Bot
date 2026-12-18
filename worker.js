/**
 * All-in-One Control Bot (Cloudflare Workers + KV)
 * Features:
 *  - Channel Post Manager (No Sender / channel name only)
 *  - Group Message & Optional Relay
 *  - Two-Way DM Support (Owner replies directly to user messages)
 *  - Silent Replace (Delete + Resend — NO "edited" tag!)
 *  - Button-Only Edit (editMessageReplyMarkup — NO "edited" tag!)
 *  - Optional Normal Edit & Delete
 *  - Official Telegram Bot API colored buttons (style: primary / success / danger)
 */

const MAX_RECENT_POSTS = 40;
const REPLY_MAP_TTL = 60 * 60 * 24 * 7; // 7 days
const STATE_TTL = 60 * 60 * 2; // 2 hours

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path === "/health") {
      return json({
        ok: true,
        bot: "All-in-One Control Bot",
        hasToken: Boolean(env.BOT_TOKEN),
        hasOwner: Boolean(env.OWNER_ID),
        hasKV: Boolean(env.BOT_KV),
        time: new Date().toISOString(),
      });
    }

    if (request.method === "GET" && path === "/setup") {
      if (!env.BOT_TOKEN) return json({ ok: false, error: "BOT_TOKEN secret missing" }, 500);
      const webhookUrl = `${url.origin}/webhook`;
      const payload = {
        url: webhookUrl,
        allowed_updates: ["message", "callback_query", "my_chat_member", "channel_post"],
      };
      if (env.WEBHOOK_SECRET) payload.secret_token = env.WEBHOOK_SECRET;
      const res = await tg(env, "setWebhook", payload);
      return json({ ok: Boolean(res.ok), webhookUrl, telegram: res });
    }

    if (request.method === "POST" && path === "/webhook") {
      if (env.WEBHOOK_SECRET) {
        const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (header !== env.WEBHOOK_SECRET) return new Response("Forbidden", { status: 403 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      ctx.waitUntil(
        handleUpdate(update, env).catch((err) => {
          console.error("Update error:", err?.stack || err);
        })
      );
      return new Response("OK", { status: 200 });
    }

    return new Response("All-in-One Control Bot is running. Visit /health or /setup.", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};

/* ---------------- Core Update Router ---------------- */

async function handleUpdate(update, env) {
  if (!env.BOT_TOKEN || !env.BOT_KV) return;

  if (update.my_chat_member) {
    await handleMyChatMember(update.my_chat_member, env);
    return;
  }

  if (update.callback_query) {
    await handleCallback(update.callback_query, env);
    return;
  }

  if (update.message) {
    await handleMessage(update.message, env);
  }
}

async function handleMyChatMember(event, env) {
  const chat = event.chat;
  const newStatus = event.new_chat_member?.status;
  if (!chat || !["channel", "group", "supergroup"].includes(chat.type)) return;

  const isActive = ["administrator", "member", "creator"].includes(newStatus);
  const key = chat.type === "channel" ? "channels" : "groups";
  const list = await getList(env, key);

  if (isActive) {
    upsertChat(list, {
      id: String(chat.id),
      title: chat.title || chat.username || String(chat.id),
      username: chat.username || "",
      type: chat.type,
    });
    await setJSON(env, key, list);
  }
}

/* ---------------- Message Handler ---------------- */

async function handleMessage(msg, env) {
  const chat = msg.chat;
  if (!chat) return;
  const ownerId = String(env.OWNER_ID || "").trim();
  const fromId = msg.from ? String(msg.from.id) : "";

  // Private chat (DM)
  if (chat.type === "private") {
    if (ownerId && fromId === ownerId) {
      await handleOwnerDM(msg, env);
    } else {
      await handleUserDM(msg, env);
    }
    return;
  }

  // Group / Supergroup incoming messages (optional relay to owner)
  if (chat.type === "group" || chat.type === "supergroup") {
    if (msg.from?.is_bot) return;
    await handleGroupIncoming(msg, env);
  }
}

/* ---------------- User DM -> Owner (Support) ---------------- */

async function handleUserDM(msg, env) {
  const ownerId = String(env.OWNER_ID || "").trim();
  const userId = String(msg.from?.id || msg.chat.id);
  const text = (msg.text || "").trim();

  if (text.startsWith("/start")) {
    await tg(env, "sendMessage", {
      chat_id: userId,
      text: "স্বাগতম! আপনার মেসেজ এখানে লিখুন — অ্যাডমিন কিছুক্ষণের মধ্যেই উত্তর দেবেন।",
    });
    if (text === "/start") return;
  }

  if (await isBlocked(env, userId)) {
    return;
  }

  if (!ownerId) return;

  const userName = fullName(msg.from);
  const usernameTag = msg.from?.username ? ` (@${msg.from.username})` : "";
  const headerText =
    `📩 <b>নতুন DM মেসেজ</b>\n` +
    `👤 ${esc(userName)}${esc(usernameTag)}\n` +
    `🆔 <code>${userId}</code>\n` +
    `<i>এই মেসেজে রিপ্লাই দিলে বট দিয়ে উত্তর চলে যাবে।</i>`;

  const headerRes = await tg(env, "sendMessage", {
    chat_id: ownerId,
    text: headerText,
    parse_mode: "HTML",
    reply_markup: inlineKb([
      [
        btn("🔁 উত্তর দিন", `reply_dm:${userId}`, "primary"),
        btn("🚫 ব্লক", `block:${userId}`, "danger"),
      ],
    ]),
  });

  if (headerRes.ok && headerRes.result?.message_id) {
    await setMap(env, `rmap:${headerRes.result.message_id}`, {
      kind: "dm",
      targetChatId: userId,
      targetMsgId: msg.message_id,
      label: `${userName}${usernameTag}`,
    });
  }

  const copied = await tg(env, "copyMessage", {
    chat_id: ownerId,
    from_chat_id: userId,
    message_id: msg.message_id,
    reply_to_message_id: headerRes.result?.message_id || undefined,
  });

  if (copied.ok && copied.result?.message_id) {
    await setMap(env, `rmap:${copied.result.message_id}`, {
      kind: "dm",
      targetChatId: userId,
      targetMsgId: msg.message_id,
      label: `${userName}${usernameTag}`,
    });
  }

  // Soft confirmation to user on first message or always? Keep subtle or skip spam.
  await setJSON(env, `user:${userId}`, {
    id: userId,
    name: userName,
    username: msg.from?.username || "",
    lastSeen: Date.now(),
  });
}

/* ---------------- Group Incoming -> Owner Relay ---------------- */

async function handleGroupIncoming(msg, env) {
  const ownerId = String(env.OWNER_ID || "").trim();
  if (!ownerId) return;

  const settings = await getSettings(env);
  if (settings.groupRelay === "off") return;

  const isReplyToBot = Boolean(msg.reply_to_message?.from?.is_bot);
  if (settings.groupRelay === "replies" && !isReplyToBot) return;

  const chatId = String(msg.chat.id);
  const sender = fullName(msg.from);
  const title = msg.chat.title || chatId;

  const headerRes = await tg(env, "sendMessage", {
    chat_id: ownerId,
    text:
      `👥 <b>গ্রুপ মেসেজ</b>\n` +
      `🏷 ${esc(title)}\n` +
      `👤 ${esc(sender)}\n` +
      `<i>রিপ্লাই দিলে এই গ্রুপেই উত্তর যাবে।</i>`,
    parse_mode: "HTML",
  });

  if (headerRes.ok && headerRes.result?.message_id) {
    await setMap(env, `rmap:${headerRes.result.message_id}`, {
      kind: "group",
      targetChatId: chatId,
      targetMsgId: msg.message_id,
      label: title,
    });
  }

  const copied = await tg(env, "copyMessage", {
    chat_id: ownerId,
    from_chat_id: chatId,
    message_id: msg.message_id,
    reply_to_message_id: headerRes.result?.message_id || undefined,
  });

  if (copied.ok && copied.result?.message_id) {
    await setMap(env, `rmap:${copied.result.message_id}`, {
      kind: "group",
      targetChatId: chatId,
      targetMsgId: msg.message_id,
      label: title,
    });
  }
}

/* ---------------- Owner DM Control ---------------- */

async function handleOwnerDM(msg, env) {
  const ownerId = String(msg.chat.id);
  const text = (msg.text || "").trim();

  if (text === "/cancel") {
    await clearState(env, ownerId);
    await tg(env, "sendMessage", {
      chat_id: ownerId,
      text: "বাতিল করা হয়েছে।",
      reply_markup: mainMenuKb(),
    });
    return;
  }

  if (text === "/start" || text === "/menu" || text === "/help") {
    await clearState(env, ownerId);
    await sendMainMenu(env, ownerId);
    return;
  }

  // /block <id> and /unblock <id>
  if (text.startsWith("/block ")) {
    const uid = text.split(/\s+/)[1];
    if (uid) {
      await setBlocked(env, uid, true);
      await tg(env, "sendMessage", { chat_id: ownerId, text: `🚫 ইউজার <code>${esc(uid)}</code> ব্লক করা হয়েছে।`, parse_mode: "HTML" });
    }
    return;
  }
  if (text.startsWith("/unblock ")) {
    const uid = text.split(/\s+/)[1];
    if (uid) {
      await setBlocked(env, uid, false);
      await tg(env, "sendMessage", { chat_id: ownerId, text: `✅ ইউজার <code>${esc(uid)}</code> আনব্লক করা হয়েছে।`, parse_mode: "HTML" });
    }
    return;
  }

  // /replace <chat_id> <msg_id>
  if (text.startsWith("/replace ")) {
    const parts = text.split(/\s+/);
    if (parts.length >= 3) {
      const targetChatId = parts[1];
      const targetMsgId = Number(parts[2]);
      if (!Number.isNaN(targetMsgId)) {
        await setState(env, ownerId, {
          step: "silent_replace_content",
          targetChatId,
          targetMsgId,
          label: `${targetChatId} #${targetMsgId}`,
          keepButtons: true,
        });
        await tg(env, "sendMessage", {
          chat_id: ownerId,
          text:
            `🔁 <b>Silent Replace চালু হয়েছে</b>\n` +
            `লক্ষ্য: <code>${esc(targetChatId)}</code> / মেসেজ #<code>${targetMsgId}</code>\n\n` +
            `এখন নতুন লেখা, ছবি, ভিডিও বা ডকুমেন্ট পাঠান।\n` +
            `পুরোনো মেসেজটা ডিলিট করে নতুন মেসেজ পাঠানো হবে — কোনো <b>edited</b> ট্যাগ থাকবে না!`,
          parse_mode: "HTML",
          reply_markup: cancelKb(),
        });
        return;
      }
    }
  }

  // Check active conversation state
  const state = await getState(env, ownerId);
  if (state) {
    await handleOwnerStateInput(msg, state, env);
    return;
  }

  // Direct reply to a relayed DM/Group message
  if (msg.reply_to_message?.message_id) {
    const map = await getJSON(env, `rmap:${msg.reply_to_message.message_id}`);
    if (map?.targetChatId) {
      const sent = await sendMsgContentToTarget(env, map.targetChatId, msg, {
        replyTo: map.targetMsgId,
      });
      if (sent?.ok && sent.result?.message_id) {
        const postRec = await recordPost(env, {
          chatId: String(map.targetChatId),
          chatTitle: map.label || String(map.targetChatId),
          chatType: map.kind || "dm",
          messageId: sent.result.message_id,
          preview: extractPreview(msg),
          hasMedia: hasMedia(msg),
          buttons: null,
        });
        await tg(env, "sendMessage", {
          chat_id: ownerId,
          text: `✅ পাঠানো হয়েছে (${esc(map.label || map.targetChatId)})`,
          parse_mode: "HTML",
          reply_markup: inlineKb([
            [
              btn("🔁 Silent Replace", `post_sr:${postRec.key}`, "primary"),
              btn("🗑 ডিলিট", `post_del:${postRec.key}`, "danger"),
            ],
          ]),
        });
      } else {
        await tg(env, "sendMessage", {
          chat_id: ownerId,
          text: `❌ পাঠানো যায়নি: ${esc(sent?.description || "Unknown error")}`,
          parse_mode: "HTML",
        });
      }
      return;
    }
  }

  // Default fallback: show main menu
  await sendMainMenu(env, ownerId);
}

async function handleOwnerStateInput(msg, state, env) {
  const ownerId = String(msg.chat.id);
  const text = (msg.text || "").trim();

  // Add channel or group
  if (state.step === "add_channel" || state.step === "add_group") {
    const targetRef = text || (msg.forward_from_chat ? String(msg.forward_from_chat.id) : "");
    if (!targetRef) {
      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text: "চ্যানেল/গ্রুপের `@username`, `-100...` ID পাঠান অথবা সেখান থেকে একটা মেসেজ ফরওয়ার্ড করুন।",
        reply_markup: cancelKb(),
      });
      return;
    }
    const info = await tg(env, "getChat", { chat_id: targetRef });
    if (!info.ok) {
      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text: `❌ পাওয়া যায়নি বা বট ওখানে অ্যাড করা নেই।\nত্রুটি: ${esc(info.description || "Unknown")}`,
        parse_mode: "HTML",
        reply_markup: cancelKb(),
      });
      return;
    }
    const chat = info.result;
    const key = state.step === "add_channel" ? "channels" : "groups";
    const list = await getList(env, key);
    upsertChat(list, {
      id: String(chat.id),
      title: chat.title || chat.username || String(chat.id),
      username: chat.username || "",
      type: chat.type,
    });
    await setJSON(env, key, list);
    await clearState(env, ownerId);
    await tg(env, "sendMessage", {
      chat_id: ownerId,
      text: `✅ সেভ হয়েছে: <b>${esc(chat.title || chat.username || chat.id)}</b>\nID: <code>${chat.id}</code>`,
      parse_mode: "HTML",
      reply_markup: mainMenuKb(),
    });
    return;
  }

  // Direct DM reply via button
  if (state.step === "reply_dm") {
    const sent = await sendMsgContentToTarget(env, state.targetChatId, msg, {});
    await clearState(env, ownerId);
    if (sent?.ok && sent.result?.message_id) {
      const rec = await recordPost(env, {
        chatId: String(state.targetChatId),
        chatTitle: state.label || String(state.targetChatId),
        chatType: "dm",
        messageId: sent.result.message_id,
        preview: extractPreview(msg),
        hasMedia: hasMedia(msg),
        buttons: null,
      });
      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text: `✅ ইউজারকে পাঠানো হয়েছে।`,
        reply_markup: postActionKb(rec.key, true),
      });
    } else {
      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text: `❌ পাঠানো যায়নি: ${esc(sent?.description || "Error")}`,
        parse_mode: "HTML",
        reply_markup: mainMenuKb(),
      });
    }
    return;
  }

  // Sending new post to a channel or group
  if (state.step === "compose_post") {
    const { textBody, replyMarkup } = extractTextAndInlineButtons(msg);
    const sent = await sendMsgContentToTarget(env, state.targetChatId, msg, {
      customText: textBody,
      replyMarkup: replyMarkup || state.replyMarkup || undefined,
    });
    await clearState(env, ownerId);

    if (sent?.ok && sent.result?.message_id) {
      const rec = await recordPost(env, {
        chatId: String(state.targetChatId),
        chatTitle: state.label || String(state.targetChatId),
        chatType: state.chatType || "channel",
        messageId: sent.result.message_id,
        preview: extractPreview(msg),
        hasMedia: hasMedia(msg),
        buttons: replyMarkup || state.replyMarkup || null,
      });
      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text:
          `✅ পোস্ট পাঠানো হয়েছে!\n` +
          `📍 <b>${esc(state.label || state.targetChatId)}</b>\n` +
          `🆔 মেসেজ #<code>${sent.result.message_id}</code>`,
        parse_mode: "HTML",
        reply_markup: postActionKb(rec.key, true),
      });
    } else {
      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text: `❌ পোস্ট করা যায়নি: ${esc(sent?.description || "Bot permissions check করুন")}`,
        parse_mode: "HTML",
        reply_markup: mainMenuKb(),
      });
    }
    return;
  }

  // Silent Replace (Delete + Resend — NO "edited" tag!)
  if (state.step === "silent_replace_content") {
    const { textBody, replyMarkup } = extractTextAndInlineButtons(msg);
    const existingPost = state.postKey ? await getJSON(env, `post:${state.postKey}`) : null;
    const finalButtons = replyMarkup || (state.keepButtons ? existingPost?.buttons : null) || undefined;

    // 1. Delete old message first
    const delRes = await tg(env, "deleteMessage", {
      chat_id: state.targetChatId,
      message_id: Number(state.targetMsgId),
    });

    // 2. Resend fresh message cleanly (NO "edited" tag)
    const sent = await sendMsgContentToTarget(env, state.targetChatId, msg, {
      customText: textBody,
      replyMarkup: finalButtons,
    });

    await clearState(env, ownerId);

    if (sent?.ok && sent.result?.message_id) {
      let postKey = state.postKey;
      const newRec = {
        key: postKey || makeKey(),
        chatId: String(state.targetChatId),
        chatTitle: existingPost?.chatTitle || state.label || String(state.targetChatId),
        chatType: existingPost?.chatType || "channel",
        messageId: sent.result.message_id,
        preview: extractPreview(msg),
        hasMedia: hasMedia(msg),
        buttons: finalButtons || null,
        updatedAt: Date.now(),
      };
      if (postKey) {
        await setJSON(env, `post:${postKey}`, newRec);
      } else {
        await recordPost(env, newRec);
        postKey = newRec.key;
      }

      const delNote = delRes.ok
        ? "পুরোনো মেসেজ ডিলিট করে নতুনভাবে পাঠানো হয়েছে।"
        : "⚠️ পুরোনো মেসেজ ডিলিট করা যায়নি (হয়তো আগেই ডিলিট বা ৪৮ ঘণ্টার বেশি পুরোনো), তবে নতুন মেসেজ পাঠানো হয়েছে।";

      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text:
          `🔁 <b>Silent Replace সম্পন্ন!</b>\n` +
          `${delNote}\n` +
          `✨ কোনো <b>edited</b> ট্যাগ নেই!\n` +
          `🆕 নতুন মেসেজ #<code>${sent.result.message_id}</code>`,
        parse_mode: "HTML",
        reply_markup: postActionKb(postKey, true),
      });
    } else {
      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text: `❌ নতুন মেসেজ পাঠানো যায়নি: ${esc(sent?.description || "Error")}`,
        parse_mode: "HTML",
        reply_markup: mainMenuKb(),
      });
    }
    return;
  }

  // Button-Only Edit (NO "edited" tag!)
  if (state.step === "edit_buttons_only") {
    const existingPost = state.postKey ? await getJSON(env, `post:${state.postKey}`) : null;
    let markup = { inline_keyboard: [] };
    if (text.toLowerCase() !== "clear" && text.toLowerCase() !== "remove") {
      markup = parseButtonLines(text);
      if (!markup || !markup.inline_keyboard?.length) {
        await tg(env, "sendMessage", {
          chat_id: ownerId,
          text:
            "সঠিক ফরম্যাটে বাটন পাঠান:\n<code>Visit | https://example.com</code>\n" +
            "পাশাপাশি ২টা বাটন দিতে: <code>Btn1 | https://a.com && Btn2 | https://b.com</code>\n" +
            "বাটন মুছে ফেলতে লিখুন: <code>clear</code>",
          parse_mode: "HTML",
          reply_markup: cancelKb(),
        });
        return;
      }
    }

    const res = await tg(env, "editMessageReplyMarkup", {
      chat_id: state.targetChatId,
      message_id: Number(state.targetMsgId),
      reply_markup: markup,
    });
    await clearState(env, ownerId);

    if (res.ok) {
      if (existingPost) {
        existingPost.buttons = markup.inline_keyboard.length ? markup : null;
        existingPost.updatedAt = Date.now();
        await setJSON(env, `post:${state.postKey}`, existingPost);
      }
      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text: `✅ বাটন আপডেট হয়েছে — কোনো <b>edited</b> ট্যাগ ছাড়াই!`,
        parse_mode: "HTML",
        reply_markup: state.postKey ? postActionKb(state.postKey, true) : mainMenuKb(),
      });
    } else {
      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text: `❌ বাটন আপডেট করা যায়নি: ${esc(res.description || "Error")}`,
        parse_mode: "HTML",
        reply_markup: mainMenuKb(),
      });
    }
    return;
  }

  // Normal In-Place Edit (Telegram adds "edited" label)
  if (state.step === "normal_edit") {
    const existingPost = state.postKey ? await getJSON(env, `post:${state.postKey}`) : null;
    const method = existingPost?.hasMedia ? "editMessageCaption" : "editMessageText";
    const payload = {
      chat_id: state.targetChatId,
      message_id: Number(state.targetMsgId),
      parse_mode: "HTML",
    };
    if (existingPost?.hasMedia) payload.caption = msg.caption || text;
    else payload.text = text;
    if (existingPost?.buttons) payload.reply_markup = existingPost.buttons;

    const res = await tg(env, method, payload);
    await clearState(env, ownerId);

    if (res.ok) {
      if (existingPost) {
        existingPost.preview = (msg.caption || text).slice(0, 60);
        existingPost.updatedAt = Date.now();
        await setJSON(env, `post:${state.postKey}`, existingPost);
      }
      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text: `✏️ নরমাল Edit সম্পন্ন হয়েছে। (এতে টেলিগ্রামের <b>edited</b> ট্যাগ দেখাবে।)`,
        parse_mode: "HTML",
        reply_markup: state.postKey ? postActionKb(state.postKey, true) : mainMenuKb(),
      });
    } else {
      await tg(env, "sendMessage", {
        chat_id: ownerId,
        text: `❌ Edit করা যায়নি: ${esc(res.description || "Error")}`,
        parse_mode: "HTML",
        reply_markup: mainMenuKb(),
      });
    }
  }
}

/* ---------------- Callback Query Handler ---------------- */

async function handleCallback(cq, env) {
  const ownerId = String(env.OWNER_ID || "").trim();
  const fromId = String(cq.from?.id || "");
  const chatId = String(cq.message?.chat?.id || fromId);
  const msgId = cq.message?.message_id;
  const data = cq.data || "";

  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });

  if (ownerId && fromId !== ownerId) return;

  if (data === "menu:home") {
    await clearState(env, chatId);
    await editOrSend(env, chatId, msgId, mainMenuText(), mainMenuKb());
    return;
  }

  if (data === "menu:cancel") {
    await clearState(env, chatId);
    await editOrSend(env, chatId, msgId, "বাতিল করা হয়েছে।", mainMenuKb());
    return;
  }

  if (data === "menu:channels") {
    await showChatList(env, chatId, msgId, "channels");
    return;
  }

  if (data === "menu:groups") {
    await showChatList(env, chatId, msgId, "groups");
    return;
  }

  if (data === "menu:recent") {
    await showRecentPosts(env, chatId, msgId);
    return;
  }

  if (data === "menu:settings") {
    await showSettings(env, chatId, msgId);
    return;
  }

  if (data === "add:channel") {
    await setState(env, chatId, { step: "add_channel" });
    await editOrSend(
      env,
      chatId,
      msgId,
      "📢 চ্যানেলের <code>@username</code> বা <code>-100...</code> ID পাঠান অথবা চ্যানেল থেকে একটা মেসেজ ফরওয়ার্ড করুন।\n(আগে বটকে চ্যানেলের অ্যাডমিন করুন।)",
      cancelKb()
    );
    return;
  }

  if (data === "add:group") {
    await setState(env, chatId, { step: "add_group" });
    await editOrSend(
      env,
      chatId,
      msgId,
      "👥 গ্রুপের <code>@username</code> বা <code>-100...</code> ID পাঠান অথবা গ্রুপ থেকে একটা মেসেজ ফরওয়ার্ড করুন।\n(বটকে গ্রুপে অ্যাড করে নিন।)",
      cancelKb()
    );
    return;
  }

  if (data.startsWith("post_to:")) {
    const [, type, targetId] = data.split(":");
    const list = await getList(env, type === "channel" ? "channels" : "groups");
    const target = list.find((c) => c.id === targetId);
    await setState(env, chatId, {
      step: "compose_post",
      targetChatId: targetId,
      chatType: type,
      label: target?.title || targetId,
    });
    const note =
      type === "channel"
        ? "চ্যানেলে শুধু <b>চ্যানেলের নাম</b> দেখাবে (বটের নাম না)।"
        : "গ্রুপে <b>বটের নাম</b> দেখিয়ে মেসেজ যাবে।";
    await editOrSend(
      env,
      chatId,
      msgId,
      `📝 <b>${esc(target?.title || targetId)}</b>-এ পোস্ট করার জন্য টেক্সট, ছবি, ভিডিও বা ডকুমেন্ট পাঠান।\n${note}\n\n` +
        `<i>বাটন যোগ করতে চাইলে মেসেজের একদম নিচে আলাদা লাইনে লিখুন:</i>\n<code>btn: Open | https://example.com</code>`,
      cancelKb()
    );
    return;
  }

  if (data.startsWith("rm_chat:")) {
    const [, type, targetId] = data.split(":");
    const key = type === "channel" ? "channels" : "groups";
    const list = await getList(env, key);
    const filtered = list.filter((c) => c.id !== targetId);
    await setJSON(env, key, filtered);
    await showChatList(env, chatId, msgId, key);
    return;
  }

  if (data.startsWith("reply_dm:")) {
    const targetId = data.slice("reply_dm:".length);
    const user = await getJSON(env, `user:${targetId}`);
    await setState(env, chatId, {
      step: "reply_dm",
      targetChatId: targetId,
      label: user?.name || targetId,
    });
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `💬 <b>${esc(user?.name || targetId)}</b>-কে পাঠানোর জন্য আপনার উত্তর লিখুন বা মিডিয়া পাঠান:`,
      parse_mode: "HTML",
      reply_markup: cancelKb(),
    });
    return;
  }

  if (data.startsWith("block:")) {
    const targetId = data.slice("block:".length);
    const blocked = await isBlocked(env, targetId);
    await setBlocked(env, targetId, !blocked);
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: blocked
        ? `✅ ইউজার <code>${esc(targetId)}</code> আনব্লক করা হয়েছে।`
        : `🚫 ইউজার <code>${esc(targetId)}</code> ব্লক করা হয়েছে।`,
      parse_mode: "HTML",
    });
    return;
  }

  if (data.startsWith("view_post:")) {
    const postKey = data.slice("view_post:".length);
    const post = await getJSON(env, `post:${postKey}`);
    if (!post) {
      await editOrSend(env, chatId, msgId, "পোস্টের তথ্য পাওয়া যায়নি।", mainMenuKb());
      return;
    }
    await editOrSend(
      env,
      chatId,
      msgId,
      `📌 <b>${esc(post.chatTitle)}</b> (#<code>${post.messageId}</code>)\n` +
        `📝 ${esc(post.preview || "(মিডিয়া পোস্ট)")}\n\n` +
        `নিচে থেকে কী করতে চান বেছে নিন:`,
      postActionKb(postKey, true)
    );
    return;
  }

  if (data.startsWith("post_sr:")) {
    const postKey = data.slice("post_sr:".length);
    const post = await getJSON(env, `post:${postKey}`);
    if (!post) {
      await editOrSend(env, chatId, msgId, "পোস্টের তথ্য পাওয়া যায়নি।", mainMenuKb());
      return;
    }
    await setState(env, chatId, {
      step: "silent_replace_content",
      postKey,
      targetChatId: post.chatId,
      targetMsgId: post.messageId,
      label: post.chatTitle,
      keepButtons: true,
    });
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text:
        `🔁 <b>Silent Replace (No 'edited' Tag)</b>\n` +
        `📍 ${esc(post.chatTitle)} (#<code>${post.messageId}</code>)\n\n` +
        `এখন নতুন লেখা, ছবি, ভিডিও বা ডকুমেন্ট পাঠান।\n` +
        `আগের বাটন রাখতে চাইলে শুধু লেখা পাঠান, অথবা নতুন বাটন দিতে নিচে <code>btn: নাম | লিংক</code> লিখুন।`,
      parse_mode: "HTML",
      reply_markup: cancelKb(),
    });
    return;
  }

  if (data.startsWith("post_btn:")) {
    const postKey = data.slice("post_btn:".length);
    const post = await getJSON(env, `post:${postKey}`);
    if (!post) {
      await editOrSend(env, chatId, msgId, "পোস্টের তথ্য পাওয়া যায়নি।", mainMenuKb());
      return;
    }
    await setState(env, chatId, {
      step: "edit_buttons_only",
      postKey,
      targetChatId: post.chatId,
      targetMsgId: post.messageId,
    });
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text:
        `🔘 <b>শুধু বাটন আপডেট (No 'edited' Tag)</b>\n` +
        `প্রতি লাইনে একটা করে বাটন পাঠান:\n` +
        `<code>Visit | https://example.com</code>\n` +
        `পাশাপাশি ২টা বাটন: <code>A | https://a.com && B | https://b.com</code>\n` +
        `সব বাটন মুছতে লিখুন: <code>clear</code>`,
      parse_mode: "HTML",
      reply_markup: cancelKb(),
    });
    return;
  }

  if (data.startsWith("post_edit:")) {
    const postKey = data.slice("post_edit:".length);
    const post = await getJSON(env, `post:${postKey}`);
    if (!post) {
      await editOrSend(env, chatId, msgId, "পোস্টের তথ্য পাওয়া যায়নি।", mainMenuKb());
      return;
    }
    await setState(env, chatId, {
      step: "normal_edit",
      postKey,
      targetChatId: post.chatId,
      targetMsgId: post.messageId,
    });
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `✏️ <b>নরমাল Edit</b> (এতে টেলিগ্রামের <b>edited</b> ট্যাগ দেখাবে)\nনতুন লেখা পাঠান:`,
      parse_mode: "HTML",
      reply_markup: cancelKb(),
    });
    return;
  }

  if (data.startsWith("post_del:")) {
    const postKey = data.slice("post_del:".length);
    const post = await getJSON(env, `post:${postKey}`);
    if (!post) {
      await editOrSend(env, chatId, msgId, "পোস্টটি পাওয়া যায়নি।", mainMenuKb());
      return;
    }
    const del = await tg(env, "deleteMessage", {
      chat_id: post.chatId,
      message_id: Number(post.messageId),
    });
    await removeRecentPost(env, postKey);
    await editOrSend(
      env,
      chatId,
      msgId,
      del.ok ? "🗑 মেসেজটি ডিলিট করা হয়েছে।" : `⚠️ ডিলিট করা যায়নি: ${esc(del.description || "Error")}`,
      mainMenuKb()
    );
    return;
  }

  if (data.startsWith("set_relay:")) {
    const mode = data.slice("set_relay:".length);
    const settings = await getSettings(env);
    settings.groupRelay = ["all", "replies", "off"].includes(mode) ? mode : "replies";
    await setJSON(env, "settings", settings);
    await showSettings(env, chatId, msgId);
  }
}

/* ---------------- Menus & Views ---------------- */

function mainMenuText() {
  return (
    `⚡ <b>All-in-One Control Bot</b>\n\n` +
    `• <b>চ্যানেল পোস্ট:</b> শুধু চ্যানেলের নাম দেখাবে\n` +
    `• <b>Silent Replace:</b> ডিলিট করে রিসেন্ড (কোনো <code>edited</code> ট্যাগ নেই)\n` +
    `• <b>DM Support & গ্রুপ মেসেজ:</b> ইনবক্স থেকেই নিয়ন্ত্রণ`
  );
}

function mainMenuKb() {
  return inlineKb([
    [
      btn("📢 চ্যানেল পোস্ট", "menu:channels", "primary"),
      btn("👥 গ্রুপ মেসেজ", "menu:groups", "primary"),
    ],
    [btn("🔁 Silent Replace / সাম্প্রতিক পোস্ট", "menu:recent", "success")],
    [btn("⚙️ সেটিংস", "menu:settings", "primary")],
  ]);
}

function cancelKb() {
  return inlineKb([[btn("❌ বাতিল", "menu:cancel", "danger")]]);
}

function postActionKb(postKey, includeBack = false) {
  const rows = [
    [btn("🔁 Silent Replace (No Tag)", `post_sr:${postKey}`, "success")],
    [
      btn("🔘 শুধু বাটন", `post_btn:${postKey}`, "primary"),
      btn("✏️ নরমাল Edit", `post_edit:${postKey}`, "primary"),
    ],
    [btn("🗑 ডিলিট", `post_del:${postKey}`, "danger")],
  ];
  if (includeBack) rows.push([btn("⬅️ মেনু", "menu:home", "primary")]);
  return inlineKb(rows);
}

async function sendMainMenu(env, chatId) {
  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: mainMenuText(),
    parse_mode: "HTML",
    reply_markup: mainMenuKb(),
  });
}

async function showChatList(env, chatId, msgId, key) {
  const list = await getList(env, key);
  const type = key === "channels" ? "channel" : "group";
  const label = type === "channel" ? "📢 চ্যানেলসমূহ" : "👥 গ্রুপসমূহ";
  const rows = [];

  for (const c of list) {
    rows.push([
      btn(`${type === "channel" ? "📢" : "👥"} ${c.title}`, `post_to:${type}:${c.id}`, "primary"),
      btn("🗑", `rm_chat:${type}:${c.id}`, "danger"),
    ]);
  }
  rows.push([btn(type === "channel" ? "➕ নতুন চ্যানেল যোগ" : "➕ নতুন গ্রুপ যোগ", `add:${type}`, "success")]);
  rows.push([btn("⬅️ মেনু", "menu:home", "primary")]);

  const body = list.length
    ? `<b>${label}</b>\nযেকোনো একটাতে চাপ দিয়ে মেসেজ/পোস্ট পাঠান:`
    : `<b>${label}</b>\nএখনো কিছু যোগ করা হয়নি। নিচের বাটনে চাপ দিয়ে যোগ করুন।`;

  await editOrSend(env, chatId, msgId, body, inlineKb(rows));
}

async function showRecentPosts(env, chatId, msgId) {
  const keys = await getList(env, "posts:recent");
  const rows = [];

  for (const k of keys.slice(0, 12)) {
    const p = await getJSON(env, `post:${k}`);
    if (!p) continue;
    const shortText = (p.preview || "মিডিয়া").replace(/\s+/g, " ").slice(0, 24);
    rows.push([btn(`${p.chatTitle}: ${shortText}`, `view_post:${k}`, "primary")]);
  }
  rows.push([btn("⬅️ মেনু", "menu:home", "primary")]);

  const text = rows.length > 1
    ? `🔁 <b>সাম্প্রতিক পোস্ট / মেসেজ</b>\nSilent Replace বা বাটন এডিট করতে নিচের যেকোনো পোস্ট বেছে নিন:\n<i>(অথবা কমান্ড দিন: <code>/replace chat_id msg_id</code>)</i>`
    : `এখনো কোনো পোস্ট রেকর্ড হয়নি। আগে বট দিয়ে একটা পোস্ট বা রিপ্লাই পাঠান।`;

  await editOrSend(env, chatId, msgId, text, inlineKb(rows));
}

async function showSettings(env, chatId, msgId) {
  const s = await getSettings(env);
  const modeLabel =
    s.groupRelay === "all" ? "সব মেসেজ" : s.groupRelay === "replies" ? "শুধু রিপ্লাই" : "বন্ধ";

  await editOrSend(
    env,
    chatId,
    msgId,
    `⚙️ <b>সেটিংস</b>\nগ্রুপ মেসেজ ইনবক্সে ফরওয়ার্ড: <b>${modeLabel}</b>`,
    inlineKb([
      [
        btn("সব মেসেজ", "set_relay:all", s.groupRelay === "all" ? "success" : "primary"),
        btn("শুধু রিপ্লাই", "set_relay:replies", s.groupRelay === "replies" ? "success" : "primary"),
        btn("বন্ধ", "set_relay:off", s.groupRelay === "off" ? "danger" : "primary"),
      ],
      [btn("⬅️ মেনু", "menu:home", "primary")],
    ])
  );
}

/* ---------------- Content Sending Helpers ---------------- */

async function sendMsgContentToTarget(env, targetChatId, msg, opts = {}) {
  const replyTo = opts.replyTo ? Number(opts.replyTo) : undefined;
  const replyMarkup = opts.replyMarkup || undefined;
  const customText = typeof opts.customText === "string" ? opts.customText : null;

  if (msg.photo?.length) {
    const fileId = msg.photo[msg.photo.length - 1].file_id;
    return tg(env, "sendPhoto", {
      chat_id: targetChatId,
      photo: fileId,
      caption: customText !== null ? customText : msg.caption || "",
      parse_mode: "HTML",
      reply_to_message_id: replyTo,
      reply_markup: replyMarkup,
    });
  }
  if (msg.video) {
    return tg(env, "sendVideo", {
      chat_id: targetChatId,
      video: msg.video.file_id,
      caption: customText !== null ? customText : msg.caption || "",
      parse_mode: "HTML",
      reply_to_message_id: replyTo,
      reply_markup: replyMarkup,
    });
  }
  if (msg.document) {
    return tg(env, "sendDocument", {
      chat_id: targetChatId,
      document: msg.document.file_id,
      caption: customText !== null ? customText : msg.caption || "",
      parse_mode: "HTML",
      reply_to_message_id: replyTo,
      reply_markup: replyMarkup,
    });
  }
  if (msg.animation) {
    return tg(env, "sendAnimation", {
      chat_id: targetChatId,
      animation: msg.animation.file_id,
      caption: customText !== null ? customText : msg.caption || "",
      parse_mode: "HTML",
      reply_to_message_id: replyTo,
      reply_markup: replyMarkup,
    });
  }
  if (msg.audio) {
    return tg(env, "sendAudio", {
      chat_id: targetChatId,
      audio: msg.audio.file_id,
      caption: customText !== null ? customText : msg.caption || "",
      parse_mode: "HTML",
      reply_to_message_id: replyTo,
      reply_markup: replyMarkup,
    });
  }
  if (msg.voice) {
    return tg(env, "sendVoice", {
      chat_id: targetChatId,
      voice: msg.voice.file_id,
      caption: customText !== null ? customText : msg.caption || "",
      parse_mode: "HTML",
      reply_to_message_id: replyTo,
      reply_markup: replyMarkup,
    });
  }
  if (msg.sticker) {
    return tg(env, "sendSticker", {
      chat_id: targetChatId,
      sticker: msg.sticker.file_id,
      reply_to_message_id: replyTo,
      reply_markup: replyMarkup,
    });
  }

  return tg(env, "sendMessage", {
    chat_id: targetChatId,
    text: customText !== null ? customText : msg.text || "",
    parse_mode: "HTML",
    reply_to_message_id: replyTo,
    reply_markup: replyMarkup,
  });
}

function extractTextAndInlineButtons(msg) {
  const raw = typeof msg.caption === "string" ? msg.caption : msg.text || "";
  const lines = raw.split(/\r?\n/);
  const textLines = [];
  const btnLines = [];

  for (const line of lines) {
    if (/^\s*btn\s*:/i.test(line)) {
      btnLines.push(line.replace(/^\s*btn\s*:/i, "").trim());
    } else {
      textLines.push(line);
    }
  }

  const replyMarkup = btnLines.length ? parseButtonLines(btnLines.join("\n")) : null;
  return { textBody: textLines.join("\n").trim(), replyMarkup };
}

function parseButtonLines(raw) {
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    const row = [];
    for (const part of clean.split("&&")) {
      const idx = part.indexOf("|");
      if (idx === -1) continue;
      const label = part.slice(0, idx).trim();
      const url = part.slice(idx + 1).trim();
      if (label && /^https?:\/\//i.test(url)) {
        row.push({ text: label, url, style: "primary" });
      }
    }
    if (row.length) rows.push(row);
  }
  return rows.length ? { inline_keyboard: rows } : null;
}

function hasMedia(msg) {
  return Boolean(msg.photo?.length || msg.video || msg.document || msg.animation || msg.audio || msg.voice);
}

function extractPreview(msg) {
  const t = msg.text || msg.caption || "";
  if (t.trim()) return t.trim().slice(0, 60);
  if (msg.photo?.length) return "[ছবি]";
  if (msg.video) return "[ভিডিও]";
  if (msg.document) return "[ডকুমেন্ট]";
  if (msg.voice) return "[ভয়েস]";
  if (msg.sticker) return "[স্টিকার]";
  return "[মেসেজ]";
}

/* ---------------- Telegram & KV Helpers ---------------- */

async function tg(env, method, payload = {}) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  try {
    return await res.json();
  } catch {
    return { ok: false, description: `HTTP ${res.status}` };
  }
}

async function editOrSend(env, chatId, msgId, text, replyMarkup) {
  if (msgId) {
    const res = await tg(env, "editMessageText", {
      chat_id: chatId,
      message_id: msgId,
      text,
      parse_mode: "HTML",
      reply_markup: replyMarkup,
    });
    if (res.ok) return res;
  }
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    reply_markup: replyMarkup,
  });
}

function btn(text, callback_data, style) {
  const b = { text, callback_data };
  if (style) b.style = style;
  return b;
}

function inlineKb(rows) {
  return { inline_keyboard: rows };
}

function esc(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function fullName(user) {
  if (!user) return "Unknown";
  return [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || user.username || String(user.id);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function makeKey() {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

async function getJSON(env, key) {
  const v = await env.BOT_KV.get(key);
  if (!v) return null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

async function setJSON(env, key, value, ttl) {
  const opts = ttl ? { expirationTtl: ttl } : undefined;
  await env.BOT_KV.put(key, JSON.stringify(value), opts);
}

async function setMap(env, key, value) {
  await setJSON(env, key, value, REPLY_MAP_TTL);
}

async function getList(env, key) {
  const v = await getJSON(env, key);
  return Array.isArray(v) ? v : [];
}

function upsertChat(list, item) {
  const idx = list.findIndex((c) => c.id === item.id);
  if (idx >= 0) list[idx] = item;
  else list.unshift(item);
}

async function getState(env, userId) {
  return getJSON(env, `state:${userId}`);
}

async function setState(env, userId, value) {
  await setJSON(env, `state:${userId}`, value, STATE_TTL);
}

async function clearState(env, userId) {
  await env.BOT_KV.delete(`state:${userId}`);
}

async function getSettings(env) {
  return (await getJSON(env, "settings")) || { groupRelay: "replies" };
}

async function isBlocked(env, userId) {
  return Boolean(await env.BOT_KV.get(`blocked:${userId}`));
}

async function setBlocked(env, userId, blocked) {
  if (blocked) await env.BOT_KV.put(`blocked:${userId}`, "1");
  else await env.BOT_KV.delete(`blocked:${userId}`);
}

async function recordPost(env, info) {
  const key = info.key || makeKey();
  const rec = { ...info, key, updatedAt: Date.now() };
  await setJSON(env, `post:${key}`, rec, 60 * 60 * 24 * 30);
  const recent = await getList(env, "posts:recent");
  const filtered = recent.filter((k) => k !== key);
  filtered.unshift(key);
  await setJSON(env, "posts:recent", filtered.slice(0, MAX_RECENT_POSTS));
  return rec;
}

async function removeRecentPost(env, key) {
  await env.BOT_KV.delete(`post:${key}`);
  const recent = await getList(env, "posts:recent");
  await setJSON(
    env,
    "posts:recent",
    recent.filter((k) => k !== key)
  );
}
```
