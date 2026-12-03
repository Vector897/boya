'use strict';

// 从收藏标题归纳「你最近在意的几件事」。
//
// 设计上有一条红线：知乎开放平台明确要求「不推断或补全画像」「不从不完整数据推断个人特征」。
// 所以这里做的是**归纳用户明示过的行为**（你收藏了这些），不是推断用户是什么人。
//   ✅ 「你收藏了 12 条关于 AI Agent 的内容」—— 可验证的事实
//   ❌ 「你是个喜欢钻研的人」          —— 性格推断，禁止
// 而且结果交给用户确认或修改，最终那句话是用户自己说的，不是系统断言。

const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/chat/completions';
const MODEL = 'deepseek-chat';

const SYSTEM_PROMPT = [
  '你在帮用户整理他自己在知乎的收藏，归纳出几个主题。',
  '',
  '严格约束：',
  '1. 只归纳收藏内容本身反映的主题，不要推断用户的性格、能力、处境或身份。',
  '2. 每个主题必须能指回具体的收藏条目作为依据，不要凭空造主题。',
  '3. 主题名用 2-6 个字的名词短语，不要用形容词评价用户。',
  '4. 一句话说明用的是陈述句，描述这批内容讲的是什么，不是描述用户这个人。',
  '5. 不要把严肃或私人的困境（家庭矛盾、健康、债务、失业等）归进「趣味」「梗」「杂谈」这类轻松主题，',
  '   即使它所在的收藏夹名字是轻松的 —— 收藏夹名不代表内容的基调。',
  '6. 同一个问题下可能收了多个不同的回答，标题会重复，这不是两件事。',
  '',
  '反例（禁止）：主题名「求知欲强」、说明「你是一个热爱学习的人」',
  '正例：主题名「AI Agent 工程」、说明「这几条讲的是 Agent 的开发课程与入门路径」',
  '',
  '输出严格的 JSON，不要加解释文字，不要用代码块包裹：',
  '{"themes":[{"name":"主题名","summary":"一句话说明","evidence":["收藏标题1","收藏标题2"]}]}',
  '',
  '归纳 3 到 6 个主题。evidence 里写原始标题，每个主题 2-5 条。'
].join('\n');

function buildUserPrompt(items) {
  const lines = items.map(it => {
    const folder = it.folder ? '[' + it.folder + '] ' : '';
    return '- ' + folder + it.title;
  });
  return '以下是用户的知乎收藏，格式是 [收藏夹] 标题：\n\n' + lines.join('\n');
}

// 模型有时会裹代码块或带前后缀，宽松地把 JSON 捞出来
function extractJSON(text) {
  const t = String(text || '').trim();
  try { return JSON.parse(t); } catch (e) {}
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    try { return JSON.parse(fenced[1]); } catch (e) {}
  }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch (e) {}
  }
  return null;
}

async function summarize(items, apiKey) {
  const resp = await fetch(DEEPSEEK_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + apiKey
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0.3,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserPrompt(items) }
      ]
    })
  });

  if (!resp.ok) {
    const body = await resp.text();
    return { ok: false, status: resp.status, detail: body.slice(0, 300) };
  }

  const data = await resp.json();
  const text = data && data.choices && data.choices[0]
    && data.choices[0].message && data.choices[0].message.content;

  const parsed = extractJSON(text);
  if (!parsed || !Array.isArray(parsed.themes)) {
    return { ok: false, status: 502, detail: '模型没有返回可解析的 JSON' };
  }

  // 只保留能对上原始标题的 evidence，防止模型编造收藏
  const known = new Set(items.map(i => i.title));
  const themes = parsed.themes
    .filter(t => t && t.name)
    .map(t => ({
      name: String(t.name).slice(0, 24),
      summary: String(t.summary || '').slice(0, 120),
      evidence: (Array.isArray(t.evidence) ? t.evidence : [])
        .filter(e => known.has(e))
        .slice(0, 5)
    }))
    // 一条依据撑不起一个主题。提示词里要求每个主题 2-5 条，但模型不一定遵守，
    // 在这里强制 —— 否则会出现「这几条讲的是…」后面只跟一条证据的情况，
    // 而且单条证据的「主题」本质上只是把那一条换了个说法。
    .filter(t => t.evidence.length >= 2);

  return { ok: true, themes };
}

module.exports = { summarize };
