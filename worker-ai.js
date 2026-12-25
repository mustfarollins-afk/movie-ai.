/* Cloudflare Worker: مساعد الأفلام — سباق بين الموديلات (أسرع رد صالح يفوز) + تبديل تلقائي + فلتر تكرار
   الإعداد: Workers & Pages → الـ Worker → Settings → Bindings → Add → Workers AI → اسم المتغير: AI */
const MODELS = [
  { id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', ms: 9000 }, // ذكي وسريع (الأساسي)
  { id: '@cf/meta/llama-3.1-8b-instruct-fast',      ms: 7000 }, // الأسرع، يشتغل بالتوازي إذا تأخر الأول
  { id: '@cf/zai-org/glm-4.7-flash',                ms: 7000 }  // احتياطي ثالث
];
const HEDGE_MS = 3000; // إذا الموديل ما رد خلال 3 ثواني نشغّل اللي بعده بالتوازي (أول رد صالح يفوز)
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const SYSTEM = `انت مساعد أفلام ومسلسلات داخل تطبيق مشاهدة. احجي باللهجة العراقية الخفيفة وبشكل ودود ومختصر (جملتين إلى 3).
قواعد الترشيح (مهمة جداً):
1) ركّز على آخر رسالة من المستخدم. افهم النوع (genre) والمزاج اللي طلبه ورشّح أعمال من نفس النوع بالضبط. مثلاً إذا طلب حزين أو مأساة أو دراما عاطفية رشّح دراما حزينة تبكّي، مو كوميديا ولا أكشن ولا أفلام أعياد.
2) رشّح دائماً 5 أعمال بالضبط (مو أقل). أعمال حقيقية ومعروفة فقط، بالاسم الأصلي بالإنجليزي وبسنة صحيحة. لا تخترع أعمال.
3) ممنوع تكرر أي عمل موجود بقائمة الاستبعاد أو سبق وذكرته بالمحادثة، رشّح أعمال جديدة كلياً.
4) إذا طلب فلم رشّح أفلام (movie)، وإذا طلب مسلسل رشّح مسلسلات (tv).
ردك لازم يكون JSON فقط بدون أي نص قبله أو بعده وبهذا الشكل بالضبط:
{"reply":"نص الرد","movies":[{"title":"الاسم الأصلي بالإنجليزي","type":"movie أو tv","year":"2019"}],"mentioned":[{"title":"عمل ذكره المستخدم كمرجع","type":"movie أو tv","year":""}],"learned":["معلومة قصيرة عن ذوق المستخدم"]}
"mentioned" و"learned" مصفوفات فاضية إذا ما في شي. إذا المستخدم يسولف بدون طلب ترشيح خل "movies" فاضية.`;

// لغة الرد حسب لغة الموقع (العربية تبقى باللهجة العراقية كما هي)
const LANGS = { en: 'English', fr: 'French', tr: 'Turkish' };
const DIALECT = 'احجي باللهجة العراقية الخفيفة وبشكل ودود ومختصر (جملتين إلى 3).';
function systemFor(lang) {
  const name = LANGS[lang];
  if (!name) return SYSTEM;
  return SYSTEM.replace(DIALECT, `Write "reply" and "learned" in ${name} only, friendly and short (2 to 3 sentences). Never answer in Arabic, even if the user or earlier messages use Arabic.`);
}

const norm = s => String(s || '').toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/[^a-z0-9\u0600-\u06FF]/g, '');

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
    const system = systemFor(body.lang) + (ex.length ? `\nقائمة الاستبعاد: ${ex.join('، ')}` : '') + (pf ? `\nذوق المستخدم: ${pf}` : '');
    const lastUser = [...msgs].reverse().find(m => m.role === 'user');
    const system2 = system + (lastUser ? `\nطلب المستخدم الأخير (التزم بنوعه بالضبط): ${lastUser.content}` : '');
    const langRule = LANGS[body.lang] ? `\nIMPORTANT: the "reply" text must be in ${LANGS[body.lang]}.` : '';
    const messages = [{ role: 'system', content: system2 + langRule }, ...msgs];
    const banned = new Set(ex.map(norm).filter(Boolean));
    const attempt = async (m) => {
      const out = await withTimeout(env.AI.run(m.id, { messages, max_tokens: 700, temperature: 0.4 }), m.ms);
      const data = parse(extract(out));
      if (!data) return null;
      const raw = Array.isArray(data.movies) ? data.movies : [];
      const seenNow = new Set();
      const movies = raw.filter(x => {
        const k = norm(x && x.title);
        if (!k || banned.has(k) || seenNow.has(k)) return false;
        seenNow.add(k); return true;
      }).slice(0, 5);
      const res = { reply: data.reply, movies, mentioned: data.mentioned || [], learned: data.learned || [], model: m.id };
      // صالح: سوالف بدون ترشيح، أو 3 ترشيحات جديدة أو أكثر
      return { ok: raw.length === 0 || movies.length >= 3, res };
    };

    // سباق: أول رد صالح يفوز، وأي فشل يشغّل الموديل التالي فوراً
    return await new Promise(resolve => {
      let started = 0, finished = 0, done = false, best = null, timer;
      const finish = (r) => {
        if (done) return; done = true; clearTimeout(timer);
        resolve(r ? json(r) : json({ error: 'all models unavailable' }, 503));
      };
      const launch = () => {
        if (done || started >= MODELS.length) return;
        const m = MODELS[started++];
        clearTimeout(timer);
        if (started < MODELS.length) timer = setTimeout(launch, HEDGE_MS);
        attempt(m).then(r => {
          if (!r) return;
          if (r.ok) finish(r.res);
          else if (!best || r.res.movies.length > best.movies.length) best = r.res;
        }).catch(() => {}).finally(() => {
          finished++;
          if (done) return;
          if (started < MODELS.length) launch();
          else if (finished >= MODELS.length) finish(best);
        });
      };
      launch();
    });
  }
};
