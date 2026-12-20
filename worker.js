/* Cloudflare Worker: مساعد الأفلام — تبديل تلقائي بين عدة موديلات (الأسرع أولاً)
   الإعداد: Workers & Pages → الـ Worker → Settings → Bindings → Add → Workers AI → اسم المتغير: AI */
const MODELS = [
  '@cf/meta/llama-3.1-8b-instruct-fast',      // الأسرع
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast', // أذكى، احتياطي
  '@cf/zai-org/glm-4.7-flash'                 // احتياطي ثالث
];
const PER_MODEL_MS = 9000;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const SYSTEM = `انت مساعد أفلام ومسلسلات داخل تطبيق مشاهدة. احجي باللهجة العراقية الخفيفة وبشكل ودود ومختصر (جملتين إلى 3).
رشّح من 3 إلى 5 أعمال تناسب طلب المستخدم وذوقه. لا تكرر أي عمل موجود بقائمة الاستبعاد.
ردك لازم يكون JSON فقط بدون أي نص قبله أو بعده وبهذا الشكل بالضبط:
{"reply":"نص الرد","movies":[{"title":"الاسم الأصلي بالإنجليزي","type":"movie أو tv","year":"2019"}],"mentioned":[{"title":"عمل ذكره المستخدم كمرجع","type":"movie أو tv","year":""}],"learned":["معلومة قصيرة عن ذوق المستخدم"]}
"mentioned" و"learned" مصفوفات فاضية إذا ما في شي. إذا المستخدم يسولف بدون طلب ترشيح خل "movies" فاضية.`;

function extract(out) {
  if (!out) return '';
  if (typeof out === 'string') return out;
  if (typeof out.response === 'string') return out.response;
  if (out.response && typeof out.response === 'object') return JSON.stringify(out.response);
  const c = out.choices && out.choices[0];
  return (c && ((c.message && c.message.content) || c.text)) || '';
}
function parse(text) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (m) { try { const d = JSON.parse(m[0]); if (d && typeof d.reply === 'string') return d; } catch (e) {} }
  return text.trim() ? { reply: text.trim().slice(0, 600), movies: [], mentioned: [], learned: [] } : null;
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout')), ms))]);

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method !== 'POST') return json({ error: 'method' }, 405);
    let body; try { body = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
    const msgs = (Array.isArray(body.messages) ? body.messages : []).slice(-8)
      .map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 800) }));
    if (!msgs.length) return json({ error: 'empty' }, 400);
    const ex = (body.exclude || []).slice(-40).map(x => typeof x === 'string' ? x : (x && x.title) || '').filter(Boolean);
    const pf = (body.profile || []).slice(-20).join('، ');
    const system = SYSTEM + (ex.length ? `\nقائمة الاستبعاد: ${ex.join('، ')}` : '') + (pf ? `\nذوق المستخدم: ${pf}` : '');
    const messages = [{ role: 'system', content: system }, ...msgs];
    for (const model of MODELS) {
      try {
        const out = await withTimeout(env.AI.run(model, { messages, max_tokens: 600, temperature: 0.7 }), PER_MODEL_MS);
        const data = parse(extract(out));
        if (data) return json({ reply: data.reply, movies: data.movies || [], mentioned: data.mentioned || [], learned: data.learned || [], model });
      } catch (e) { /* نجرب الموديل التالي */ }
    }
    return json({ error: 'all models unavailable' }, 503);
  }
};
