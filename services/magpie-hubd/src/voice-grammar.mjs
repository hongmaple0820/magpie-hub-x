/**
 * Deterministic ~1ms Zero-LLM Voice Command Grammar (inspired by freefall).
 * Executes high-frequency HUD/Inbox/Pet commands locally without wasting LLM tokens.
 */
export function parseFastVoiceCommand(transcript, context = {}) {
  const t = String(transcript || "").trim().replace(/[。！!？?，,]+$/g, "");
  if (!t) return { matched: false };

  // 1. Approval shortcuts (respect risk rank!)
  if (/^(允许|批准|同意|放行|通过|approve|allow)$/i.test(t)) {
    const topAsk = context.topAsk;
    if (!topAsk) return { matched: true, intent: "no_pending_ask", safeToAutoExecute: true, params: {} };
    const rk = topAsk.risk?.rank ?? 0;
    return {
      matched: true,
      intent: "answer_ask",
      safeToAutoExecute: rk === 0, // Only LOW risk auto-executes by voice alone
      requiresConfirmation: rk >= 1,
      params: { id: topAsk.ref, value: "allowed-once", riskRank: rk },
    };
  }
  if (/^(拒绝|驳回|不允许|reject|deny)$/i.test(t)) {
    const topAsk = context.topAsk;
    return {
      matched: true,
      intent: "answer_ask",
      safeToAutoExecute: Boolean(topAsk),
      params: topAsk ? { id: topAsk.ref, value: "rejected" } : {},
    };
  }

  // 2. Stop active agent / group
  if (/^(停止|停下|中止|stop|cancel|abort)$/i.test(t)) {
    return { matched: true, intent: "stop_active", safeToAutoExecute: true, params: {} };
  }

  // 3. Query quotas / sessions
  if (/(?:查|看|还有多少|剩余).{0,6}(?:额度|配额|余额|quota)/i.test(t) || /^额度$/i.test(t)) {
    return { matched: true, intent: "query_quotas", safeToAutoExecute: true, params: {} };
  }
  if (/(?:谁在|哪些|几个|看下).{0,6}(?:干活|运行|会话|忙|sessions?)/i.test(t)) {
    return { matched: true, intent: "query_sessions", safeToAutoExecute: true, params: {} };
  }

  // 4. Add todo / note
  const todoMatch = /^(?:记(?:一下|个)?待办|提醒我)\s*[:：]?\s*(.+)$/i.exec(t);
  if (todoMatch) {
    return { matched: true, intent: "add_todo", safeToAutoExecute: true, params: { text: todoMatch[1].trim() } };
  }

  const noteMatch = /^(?:记(?:一下|个)?(?:便签|笔记))\s*[:：]?\s*(.+)$/i.exec(t);
  if (noteMatch) {
    return { matched: true, intent: "add_note", safeToAutoExecute: true, params: { text: noteMatch[1].trim() } };
  }

  // 5. Switch group/bot
  const switchMatch = /^(?:切到|打开|切换)(?:群|项目|bot)?\s*(.+)$/i.exec(t);
  if (switchMatch && Array.isArray(context.groups)) {
    const q = switchMatch[1].trim().toLowerCase();
    const hit = context.groups.find((g) => g.name.toLowerCase().includes(q));
    if (hit) return { matched: true, intent: "switch_group", safeToAutoExecute: true, params: { groupId: hit.id, name: hit.name } };
  }

  return { matched: false };
}
